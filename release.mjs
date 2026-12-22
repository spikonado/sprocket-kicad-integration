// Releases a new KiCad integration version to a GitHub release of this repository. A release holds
// the newest KiCad release or release candidate of KICAD_SERIES that has every platform's build, a
// patched kipy wheel, patched KiCadRoutingTools archives, requirements.txt, and manifest.json. A new
// kipy commit, KiCadRoutingTools release, or change to the build/patch files bumps the minor
// version; a new KiCad build alone bumps the patch version.
// Needs bun, curl, gh, git, tar, unzip, uv, minisign, osslsigncode, and rcodesign.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	closeSync,
	copyFileSync,
	createReadStream,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = process.env.GITHUB_REPOSITORY ?? 'spikonado/sprocket-kicad-integration';
const INITIAL_VERSION = '0.4.0';

const BUCKET = 'https://kicad-downloads.s3.cern.ch';

// Nightlies change file formats that released KiCad can't read, so files agents write must come
// from a release series users can install.
const KICAD_SERIES = '11.0';

const KIPY_REPOSITORY = 'https://gitlab.com/kicad/code/kicad-python';

const ROUTING_TOOLS_REPOSITORY = 'drandyhaas/KiCadRoutingTools';

// Upstream builds grid_router only for these platforms.
const ROUTING_TOOLS_BINARIES = {
	'darwin-arm64': 'grid_router-macos-arm64.so',
	'darwin-x64': 'grid_router-macos-x86_64.so',
	'linux-x64': 'grid_router-linux-x86_64.so',
	'win32-x64': 'grid_router-windows-x86_64.pyd'
};

const ROUTING_TOOLS_MARKER =
	"sys_platform == 'darwin' or (sys_platform == 'linux' and platform_machine == 'x86_64') or (sys_platform == 'win32' and platform_machine == 'AMD64')";

const PYTHON = '3.12';

// From https://kicad-downloads.s3.cern.ch/appimage/nightly/latest.json: current and next.
const MINISIGN_KEYS = [
	'RWSyix0AVvjWQGZChX64ywBpE5XqV1Eg+ZXYHR3Y27md9EoZ0AtVr9i9',
	'RWRnfcjl00yhHWT7UZlxbQzENG6+ssy/5EGXX9qi+bXha+ErCjEPkQM5'
];

const WINDOWS_SIGNER = 'CN=KICAD SERVICES CORPORATION';

const APPLE_SIGNER = 'Developer ID Application: KiCad Services Corporation (9FQDHNY6U2)';

const toolDir = dirname(fileURLToPath(import.meta.url));

const TAG_PREFIX = 'v';

// Applied in order. When a patch stops applying because upstream released its fix, delete it.
const KIPY_PATCHES = [
	'patches/kipy-cli-env.patch',
	'patches/kipy-footprint-zone-position.patch'
];

// board-escalation is Sprocket's policy and stays: agents write the fab's minimums into Board Setup,
// so no descent may go below them.
const ROUTING_TOOLS_PATCHES = [
	'patches/routing-tools-board-escalation.patch',
	'patches/routing-tools-plane-layer-warning.patch',
	'patches/routing-tools-signal-review.patch',
	'patches/routing-tools-fanout-check.patch'
];

const BUILD_FILES = [
	'release.mjs',
	'smoke-test.py',
	...KIPY_PATCHES,
	...ROUTING_TOOLS_PATCHES
];

function run(command, args, options = {}) {
	return execFileSync(command, args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'inherit'],
		...options
	});
}

function applyPatches(directory, patches) {
	run('git', ['-C', directory, 'apply', ...patches.map((patch) => join(toolDir, patch))]);
}

async function listKeys(prefix) {
	const keys = [];
	let token = '';

	do {
		const params = new URLSearchParams({ 'list-type': '2', prefix });

		if (token) {
			params.set('continuation-token', token);
		}

		const response = await fetch(`${BUCKET}/?${params}`);

		if (!response.ok) {
			throw new Error(`Listing ${prefix} failed: ${response.status}`);
		}

		const xml = await response.text();
		keys.push(...[...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1]));
		token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ?? '';
	} while (token);

	return new Set(keys);
}

async function newestCompleteBuild() {
	const [linux, windows, macos] = await Promise.all(
		['appimage/stable/', 'windows/stable/', 'osx/stable/'].map(listKeys)
	);

	// Linux respins of a version append `-N`; the Windows and macOS builds keep the version's name.
	const appImage = new RegExp(
		`^appimage/stable/kicad-((${KICAD_SERIES.replace('.', '\\.')}\\.(\\d+)(?:-rc(\\d+))?)(?:-(\\d+))?)-x86_64\\.AppImage\\.tar$`
	);

	const builds = [...linux]
		.flatMap((key) => {
			const match = key.match(appImage);

			if (!match) {
				return [];
			}

			const [, fileVersion, version, patch, rc, respin] = match;

			return [
				{
					fileVersion,
					version,
					order: [Number(patch), rc ? Number(rc) : Number.MAX_SAFE_INTEGER, Number(respin ?? 0)],
					appImage: `appimage/stable/kicad-${fileVersion}-x86_64.AppImage`,
					exes: ['x86_64', 'arm64'].map((arch) => `windows/stable/kicad-${version}-${arch}.exe`),
					dmg: `osx/stable/kicad-unified-universal-${version}.dmg`
				}
			];
		})
		.sort((a, b) => b.order.map((part, index) => part - a.order[index]).find(Boolean) ?? 0);

	return builds.find(
		(build) =>
			linux.has(`${build.appImage}.minisig`) &&
			build.exes.every((exe) => windows.has(exe)) &&
			macos.has(build.dmg)
	);
}

function download(url, directory) {
	const path = join(directory, basename(url));
	run('curl', [
		'--fail',
		'--silent',
		'--show-error',
		'--location',
		'--retry',
		'3',
		'--output',
		path,
		url
	]);

	return path;
}

async function sha256(path, end) {
	const hash = createHash('sha256');

	for await (const chunk of createReadStream(path, { end })) {
		hash.update(chunk);
	}

	return hash.digest('hex');
}

function verifyAppImage(appImage, signature, fileVersion) {
	const verified = MINISIGN_KEYS.some((key) => {
		try {
			return run('minisign', ['-V', '-P', key, '-m', appImage, '-x', signature]).includes(
				`Trusted comment: KiCad-${fileVersion}-x86_64.AppImage`
			);
		} catch {
			return false;
		}
	});

	if (!verified) {
		throw new Error(`${basename(appImage)} has no valid KiCad minisign signature`);
	}
}

function verifyExe(exe) {
	// The GlobalSign code signing root is not in the system TLS bundle; the timestamp root is.
	const output = run('osslsigncode', [
		'verify',
		'-CAfile',
		join(toolDir, 'globalsign-code-signing-root-r45.pem'),
		'-TSA-CAfile',
		'/etc/ssl/certs/ca-certificates.crt',
		'-in',
		exe
	]);

	if (
		!new RegExp(
			`Signer's certificate:\\s+-+\\s+Signer #0:\\s+Subject: [^\\n]*${WINDOWS_SIGNER},`
		).test(output)
	) {
		throw new Error(`${basename(exe)} is not signed by ${WINDOWS_SIGNER}`);
	}
}

function readAt(fd, offset, length) {
	const buffer = Buffer.alloc(length);
	readSync(fd, buffer, 0, length, offset);

	return buffer;
}

// rcodesign checks the CMS signature and certificate chain but cannot verify a DMG's contents,
// so this checks that the signed code directory covers the whole image and its trailer.
async function verifyDmg(dmg) {
	const info = run('rcodesign', ['print-signature-info', dmg]);
	const [certificates, signers] = info.split('\n          signers:\n');
	const bag = certificates.split('- subject: ').slice(1);

	const isKiCad = (certificate) =>
		certificate.includes(APPLE_SIGNER) && certificate.includes('chains_to_apple_root_ca: true');

	const signer = signers?.match(
		/^\s+- issuer: [^\n]*\n[\s\S]*?message_digest: ([0-9a-f]+)[\s\S]*?signature_verifies: (\w+)/
	);

	// rcodesign verifies the signature only against certificates in the bag, so allowing just
	// Apple CAs and KiCad's certificate there ties the signer to KiCad.
	if (
		!bag.some(isKiCad) ||
		!bag.every(
			(certificate) =>
				isKiCad(certificate) || /is_apple_(root|intermediate)_ca: true/.test(certificate)
		) ||
		signer?.[2] !== 'true'
	) {
		throw new Error(`${basename(dmg)} is not signed by ${APPLE_SIGNER}`);
	}

	if (!info.includes(`identifier: ${basename(dmg, '.dmg')}\n`)) {
		throw new Error(`${basename(dmg)} was signed under another name`);
	}

	const fd = openSync(dmg, 'r');
	const koly = readAt(fd, statSync(dmg).size - 512, 512);
	const signatureOffset = Number(koly.readBigUInt64BE(296));
	const superblob = readAt(fd, signatureOffset, Number(koly.readBigUInt64BE(304)));
	closeSync(fd);
	const blobCount = superblob.readUInt32BE(8);

	const indexEntry = [...Array(blobCount).keys()].find(
		(index) => superblob.readUInt32BE(12 + index * 8) === 0
	);

	const start = superblob.readUInt32BE(16 + indexEntry * 8);
	const directory = superblob.subarray(start, start + superblob.readUInt32BE(start + 4));
	const hashOffset = directory.readUInt32BE(16);

	const slot = (index) =>
		directory.subarray(hashOffset + index * 32, hashOffset + (index + 1) * 32).toString('hex');

	koly.writeBigUInt64BE(koly.readBigUInt64BE(216) + koly.readBigUInt64BE(224), 296);
	koly.writeBigUInt64BE(0n, 304);

	if (
		createHash('sha256').update(directory).digest('hex') !== signer[1] ||
		directory.readUInt32BE(28) !== 1 ||
		directory.readUInt32BE(32) !== signatureOffset ||
		directory[37] !== 2 ||
		slot(0) !== (await sha256(dmg, signatureOffset - 1)) ||
		slot(-6) !== createHash('sha256').update(koly).digest('hex')
	) {
		throw new Error(`${basename(dmg)} does not match its code signature`);
	}
}

function buildKipy(work, expectedCommit) {
	const source = join(work, 'kicad-python');
	run('git', [
		'clone',
		'--quiet',
		'--depth',
		'1',
		'--recurse-submodules',
		'--shallow-submodules',
		KIPY_REPOSITORY,
		source
	]);
	const commit = run('git', ['-C', source, 'rev-parse', 'HEAD']).trim();

	if (commit !== expectedCommit) {
		throw new Error(`kicad-python moved from ${expectedCommit} to ${commit} meanwhile; rerun`);
	}

	applyPatches(source, KIPY_PATCHES);
	// Poetry emits a platform wheel; the build script writes the pure one to the source's dist.
	run(
		'uv',
		['build', '--wheel', '--python', PYTHON, '--out-dir', join(work, 'poetry-dist'), source],
		{ stdio: ['ignore', 'ignore', 'inherit'] }
	);

	const wheel = readdirSync(join(source, 'dist')).find((name) =>
		name.endsWith('-py3-none-any.whl')
	);

	const path = join(work, wheel);
	renameSync(join(source, 'dist', wheel), path);

	return path;
}

// Route.py loads `rust_router/grid_router`, which only the KiCad plugin's loader copies from the
// platform's binary, so each platform gets its own archive with the binary under that name.
async function buildRoutingTools(work, release) {
	const version = release.tag_name.replace(/^v/, '');
	const asset = release.assets.find(({ name }) => name === `KiCadRoutingTools-${version}.zip`);
	const zip = download(asset.browser_download_url, work);

	if (`sha256:${await sha256(zip)}` !== asset.digest) {
		throw new Error(`${asset.name} does not match its release digest`);
	}

	run('unzip', ['-q', zip, 'plugins/*', '-d', work]);
	rmSync(zip);
	const tree = join(work, 'routing-tools');
	renameSync(join(work, 'plugins'), tree);
	applyPatches(tree, ROUTING_TOOLS_PATCHES);
	// The boards belong to other projects and the agent skills to upstream's harness.
	rmSync(join(tree, '.claude'), { recursive: true, force: true });

	for (const path of readdirSync(tree, { recursive: true })) {
		if (/\.kicad_(pcb|pro)(\.gz)?$/.test(path)) {
			rmSync(join(tree, path));
		}
	}

	const archives = Object.fromEntries(
		Object.entries(ROUTING_TOOLS_BINARIES).map(([platform, binary]) => {
			const loaded = join(tree, 'rust_router', `grid_router${extname(binary)}`);

			copyFileSync(join(tree, 'rust_router', binary), loaded);
			const archive = join(work, `kicad-routing-tools-${version}-${platform}.tar.gz`);
			run('tar', ['-czf', archive, '--exclude=grid_router-*', '-C', tree, '.']);
			rmSync(loaded);

			return [platform, archive];
		})
	);

	rmSync(tree, { recursive: true });

	return archives;
}

function compileRequirements(wheel, path) {
	// Pillow is for kicad-view, which renders with KiCadRoutingTools.
	const routingTools = ['numpy', 'scipy', 'shapely', 'pillow'].map(
		(name) => `${name} ; ${ROUTING_TOOLS_MARKER}`
	);

	// Agents read datasheets with PyMuPDF and plot with matplotlib. PyMuPDF 2 adds onnxruntime
	// and drops the Intel macOS and Windows on Arm wheels.
	const agentTools = ['matplotlib', 'pymupdf<2'];

	run(
		'uv',
		[
			'pip',
			'compile',
			'--universal',
			'--generate-hashes',
			'--python-version',
			PYTHON,
			'--no-header',
			'--no-annotate',
			'--no-emit-package',
			'kicad-python',
			'--output-file',
			path,
			'-'
		],
		{ input: [`kicad-python @ file://${wheel}`, ...routingTools, ...agentTools, ''].join('\n') }
	);
}

function smokeTest(work, appImage, wheel, requirements, routingToolsArchive) {
	const kicad = join(work, 'kicad');
	const venv = join(work, 'venv');
	const routingTools = join(work, 'routing-tools');
	mkdirSync(kicad);
	mkdirSync(routingTools);
	run('tar', ['-xzf', routingToolsArchive, '-C', routingTools]);
	// The AppImage's uruntime embeds the dwarfsextract that reads its image.
	run(appImage, [
		'--appimage-dwarfsextract',
		'--input',
		appImage,
		'--image-offset',
		'auto',
		'--output',
		kicad,
		'--log-level',
		'error'
	]);
	run('uv', ['venv', '--quiet', '--managed-python', '--python', PYTHON, venv]);
	run('uv', [
		'pip',
		'install',
		'--quiet',
		'--python',
		venv,
		'--require-hashes',
		'--requirement',
		requirements
	]);
	run('uv', ['pip', 'install', '--quiet', '--python', venv, '--no-deps', wheel]);
	run(
		join(venv, 'bin', 'python'),
		[join(toolDir, 'smoke-test.py'), join(kicad, 'share', 'kicad', 'template'), routingTools],
		{
			env: { ...process.env, KICAD_CLI_PATH: join(kicad, 'bin', 'kicad-cli') },
			stdio: ['ignore', 'inherit', 'inherit']
		}
	);
	rmSync(kicad, { recursive: true, force: true });
	rmSync(venv, { recursive: true, force: true });
	rmSync(routingTools, { recursive: true, force: true });
}

function latestRelease() {
	try {
		return JSON.parse(
			run('gh', ['api', `repos/${REPOSITORY}/releases/latest`], { stdio: 'pipe' })
		);
	} catch (error) {
		if (error.stdout?.includes('"status":"404"')) {
			return undefined;
		}

		throw error;
	}
}

async function latestManifest(release) {
	const asset = release?.assets?.find((candidate) => candidate.name === 'manifest.json');

	if (!asset) {
		return undefined;
	}

	const response = await fetch(asset.browser_download_url, {
		headers: { 'User-Agent': 'sprocket-kicad-integration' }
	});

	if (!response.ok) {
		throw new Error(`Downloading ${release.tag_name} manifest.json failed: ${response.status}`);
	}

	return response.json();
}

function lastCommit(paths) {
	return run('git', ['log', '-1', '--format=%H', '--', ...paths], { cwd: toolDir }).trim();
}

function changedSince(commit, paths) {
	const changed = run('git', ['diff', '--name-only', commit, 'HEAD', '--', ...paths], {
		cwd: toolDir
	});

	return changed.trim() !== '';
}

function nextVersion(pinned, bump) {
	const [major, minor, patch] = pinned.split('.').map(Number);

	return bump === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

function releaseNotes(build, kipyCommit, routingToolsRelease, buildCommit) {
	return [
		`Unmodified upstream KiCad ${build.version} builds, downloaded from ${BUCKET} after checking each platform's signature.`,
		'',
		`Corresponding source: https://gitlab.com/kicad/code/kicad/-/tree/${build.version}`,
		'',
		`The kicad-python wheel is built from ${KIPY_REPOSITORY}/-/tree/${kipyCommit}, patched with \`patches/kipy-*.patch\` at the commit linked below.`,
		'',
		`The \`kicad-routing-tools-*\` archives are https://github.com/${ROUTING_TOOLS_REPOSITORY}/releases/tag/${routingToolsRelease.tag_name} without its example boards, patched with \`patches/routing-tools-*.patch\` at the commit linked below. Each holds its platform's \`grid_router\` binary.`,
		'',
		'`requirements.txt` pins the Python dependencies of both.',
		'',
		`Built by https://github.com/${REPOSITORY}/tree/${buildCommit}.`
	].join('\n');
}

async function createRelease(version, tag, notes, build, kipyCommit, routingToolsRelease, buildCommit) {
	const work = mkdtempSync(join(tmpdir(), 'kicad-'));

	try {
		const tar = download(`${BUCKET}/${build.appImage}.tar`, work);
		const signature = download(`${BUCKET}/${build.appImage}.minisig`, work);

		run('tar', ['-xf', tar, '-C', work]);
		rmSync(tar);
		const appImage = join(work, basename(build.appImage));
		verifyAppImage(appImage, signature, build.fileVersion);

		const kipy = buildKipy(work, kipyCommit);
		const requirements = join(work, 'requirements.txt');
		compileRequirements(kipy, requirements);
		const routingTools = await buildRoutingTools(work, routingToolsRelease);
		smokeTest(work, appImage, kipy, requirements, routingTools['linux-x64']);

		const exes = build.exes.map((exe) => download(`${BUCKET}/${exe}`, work));
		exes.forEach(verifyExe);
		const dmg = download(`${BUCKET}/${build.dmg}`, work);
		await verifyDmg(dmg);

		const manifest = join(work, 'manifest.json');
		writeFileSync(
			manifest,
			`${JSON.stringify(
				{
					version,
					buildCommit,
					kicad: { version: build.version },
					platforms: {
						'darwin-arm64': basename(dmg),
						'darwin-x64': basename(dmg),
						'linux-x64': basename(appImage),
						'win32-arm64': basename(exes[1]),
						'win32-x64': basename(exes[0])
					},
					kipy: { commit: kipyCommit, asset: basename(kipy) },
					routingTools: {
						version: routingToolsRelease.tag_name.replace(/^v/, ''),
						platforms: Object.fromEntries(
							Object.entries(routingTools).map(([platform, path]) => [platform, basename(path)])
						)
					}
				},
				null,
				'\t'
			)}\n`
		);

		// gh uploads the assets to a draft and publishes it only once all are in.
		run(
			'gh',
			[
				'release',
				'create',
				tag,
				'--repo',
				REPOSITORY,
				'--latest',
				'--title',
				tag,
				'--notes',
				notes,
				appImage,
				...exes,
				dmg,
				kipy,
				...Object.values(routingTools),
				requirements,
				manifest
			],
			{ stdio: ['ignore', 'inherit', 'inherit'] }
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const build = await newestCompleteBuild();

if (!build) {
	throw new Error(`No KiCad ${KICAD_SERIES} release has builds for every platform`);
}

const kipyCommit = run('git', ['ls-remote', KIPY_REPOSITORY, 'HEAD']).split('\t')[0];

const routingToolsRelease = JSON.parse(
	run('gh', ['api', `repos/${ROUTING_TOOLS_REPOSITORY}/releases/latest`])
);

const routingToolsVersion = routingToolsRelease.tag_name.replace(/^v/, '');

const previous = await latestManifest(latestRelease());

const buildCommit = lastCommit(BUILD_FILES);

let version;

if (!previous) {
	version = INITIAL_VERSION;
} else {
	const buildChanged =
		changedSince(previous.buildCommit, BUILD_FILES) ||
		previous.kipy.commit !== kipyCommit ||
		previous.routingTools.version !== routingToolsVersion;

	if (!buildChanged && previous.platforms['linux-x64'] === basename(build.appImage)) {
		console.log(`KiCad integration v${previous.version} is current.`);
		process.exit(0);
	}

	version = nextVersion(previous.version, buildChanged ? 'minor' : 'patch');
}

const notes = releaseNotes(build, kipyCommit, routingToolsRelease, buildCommit);
const tag = `${TAG_PREFIX}${version}`;

await createRelease(version, tag, notes, build, kipyCommit, routingToolsRelease, buildCommit);
console.log(`Published KiCad integration ${tag}.`);
