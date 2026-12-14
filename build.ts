import { spawnSync } from 'bun';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { createHash } from 'crypto';
import chalk from 'chalk';

const extensionDir = 'extension';
const artifactsDir = 'dist';
const stagingRoot = join(artifactsDir, '.staging');
const manifestPath = join(extensionDir, 'manifest.json');

const args = process.argv.slice(2);
const sign = args.includes('--sign');
const skipExt = args.includes('--native-only');
const versionBumpArg = args.find(arg => arg.startsWith('--version-bump='))?.split('=')[1] || 'patch';

if (!['major', 'minor', 'patch'].includes(versionBumpArg)) {
    console.error(chalk.red("Invalid version bump type. Use 'major', 'minor', or 'patch'."));
    process.exit(1);
}

function commandExists(command: string): boolean {
    const { exitCode } = spawnSync({
        cmd: [process.platform === 'win32' ? 'where' : 'which', command],
        stdout: 'ignore',
        stderr: 'ignore',
    });
    return exitCode === 0;
}

if (!commandExists('go')) {
    console.error(chalk.red('Go toolchain not found in PATH. Install Go (e.g. `mise use go@latest`).'));
    process.exit(1);
}

if (!existsSync(artifactsDir)) {
    mkdirSync(artifactsDir, { recursive: true });
}

async function buildExtensions() {
    const webExtCmd = commandExists('web-ext') ? ['web-ext'] : ['bunx', 'web-ext'];

    if (sign) {
        console.log(chalk.blue('Bumping manifest version...'));
        const manifest = await Bun.file(manifestPath).json();
        const oldVersion = manifest.version;
        const [major, minor, patch] = oldVersion.split('.').map(Number);

        let newVersion = oldVersion;
        if (versionBumpArg === 'major') newVersion = `${major + 1}.0.0`;
        else if (versionBumpArg === 'minor') newVersion = `${major}.${minor + 1}.0`;
        else newVersion = `${major}.${minor}.${patch + 1}`;

        manifest.version = newVersion;
        await Bun.write(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
        console.log(chalk.cyan(`Version bumped from ${oldVersion} to ${newVersion}`));
    }

    const baseManifest = await Bun.file(manifestPath).json();
    const version = baseManifest.version || '2.0.0';

    // 1. Firefox MV3 package (.xpi)
    console.log(chalk.blue('Building Firefox extension (.xpi)...'));
    const ffRes = spawnSync(
        [
            ...webExtCmd,
            'build',
            '--source-dir', extensionDir,
            '--artifacts-dir', artifactsDir,
            '--filename', `yt-dlp_downloader-firefox-${version}.xpi`,
            '--overwrite-dest',
        ],
        { stdio: ['ignore', 'inherit', 'inherit'] }
    );
    if (ffRes.exitCode !== 0) {
        console.error(chalk.red('Firefox extension build failed.'));
        process.exit(1);
    }

    if (sign) {
        console.log(chalk.blue('Signing Firefox extension...'));
        const signResult = spawnSync(
            [...webExtCmd, 'sign', '--source-dir', extensionDir, '--artifacts-dir', artifactsDir],
            { stdio: ['ignore', 'inherit', 'inherit'] }
        );
        if (signResult.exitCode !== 0) {
            console.error(chalk.red('Firefox extension signing failed.'));
            process.exit(1);
        }
    }

    // 2. Chromium MV3 package (service_worker + deterministic public key so ID is fixed across all machines)
    console.log(chalk.blue('Building Chromium extension...'));
    const chromiumDir = join(stagingRoot, 'chromium');
    rmSync(chromiumDir, { recursive: true, force: true });
    mkdirSync(chromiumDir, { recursive: true });
    cpSync(extensionDir, chromiumDir, { recursive: true });

    const chromiumManifest = structuredClone(baseManifest);
    delete chromiumManifest.browser_specific_settings;
    chromiumManifest.background = { service_worker: 'background.js' };
    // tabHide is Firefox-only; Chromium loads the page again in a minimized window instead.
    chromiumManifest.permissions = baseManifest.permissions.filter((p) => p !== 'tabHide');
    chromiumManifest.optional_permissions = ['cookies'];
    chromiumManifest.optional_host_permissions = ['http://*/*', 'https://*/*'];
    // Public RSA key (no private key needed) deriving fixed Chromium extension ID: pppkojhiibifapofajmalniikgomljnm
    chromiumManifest.key = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4PRDNHov0SxWcnxw+g/W2SlaG1xdzLHP/cvqGexFUWyiWY0tP7TMGi0YlAZuRxtc7s11BhYl3sISBrwJrJymaonBYfE1Hm/F+pJ5lrvS26Yj6I2t4KszglVJz8LH8KTCi+OmlfJKAo4fWj3icgzDe743+Y2Ddnkr+O8+eRR8RXtf4C3GQqUVHP8h+2+/ldKkphB1nfOwVsVX6vRpWYsYpoA3Cl45YiO+JUUyYox0soi0SO/W+bMRWgx2k3sHDBCZf4kAOxzmnzvZy9B4VqLgQ/JBPYD2cPS3YNvrFktN2l9da8ucwv7l+DOeNnQcmgHFLe8qYKf/X3CS2qD0VTROvwIDAQAB';
    writeFileSync(join(chromiumDir, 'manifest.json'), JSON.stringify(chromiumManifest, null, 2) + '\n');

    const chRes = spawnSync(
        [
            ...webExtCmd,
            'build',
            '--source-dir', chromiumDir,
            '--artifacts-dir', artifactsDir,
            '--filename', `yt-dlp_downloader-chromium-${version}.zip`,
            '--overwrite-dest',
        ],
        { stdio: ['ignore', 'inherit', 'inherit'] }
    );
    rmSync(stagingRoot, { recursive: true, force: true });
    if (chRes.exitCode !== 0) {
        console.error(chalk.red('Chromium extension build failed.'));
        process.exit(1);
    }

    console.log(chalk.green(`Built Firefox & Chromium extensions (v${version}).`));
}

async function buildNativeConnectors() {
    console.log(chalk.magentaBright('\nBuilding static Go native connectors for all platforms...'));

    const manifest = await Bun.file(manifestPath).json();
    const version = manifest.version || '2.0.0';

    const nativeOutputDir = resolve(artifactsDir, 'native');
    if (!existsSync(nativeOutputDir)) {
        mkdirSync(nativeOutputDir, { recursive: true });
    }

    const targets = [
        { goos: 'linux', goarch: 'amd64', outfile: 'ytdlp_connector_linux_amd64' },
        { goos: 'linux', goarch: 'arm64', outfile: 'ytdlp_connector_linux_arm64' },
        { goos: 'windows', goarch: 'amd64', outfile: 'ytdlp_connector_windows_amd64.exe' },
        { goos: 'darwin', goarch: 'amd64', outfile: 'ytdlp_connector_macos_amd64' },
        { goos: 'darwin', goarch: 'arm64', outfile: 'ytdlp_connector_macos_arm64' },
    ];

    const checksumLines: string[] = [];

    for (const { goos, goarch, outfile } of targets) {
        const outPath = join(nativeOutputDir, outfile);
        console.log(chalk.cyan(`Building ${goos}/${goarch} -> ${outfile} (v${version})...`));

        const res = spawnSync(
            ['go', 'build', '-trimpath', `-ldflags=-s -w -X main.ConnectorVersion=${version}`, '-o', outPath, '.'],
            {
                cwd: resolve('native'),
                env: {
                    ...process.env,
                    CGO_ENABLED: '0',
                    GOOS: goos,
                    GOARCH: goarch,
                },
                stdio: ['ignore', 'inherit', 'inherit'],
            }
        );

        if (res.exitCode !== 0) {
            console.error(chalk.red(`Native connector build failed for ${goos}/${goarch}.`));
            process.exit(1);
        }

        const hash = createHash('sha256').update(readFileSync(outPath)).digest('hex');
        checksumLines.push(`${hash}  ${outfile}`);
    }

    writeFileSync(join(nativeOutputDir, 'SHA256SUMS'), checksumLines.join('\n') + '\n');
    console.log(chalk.green(`\nAll static native connectors + SHA256SUMS built in '${nativeOutputDir}'.`));
}

if (!skipExt) {
    await buildExtensions();
}
await buildNativeConnectors();
console.log(chalk.green('\nBuild process completed.'));
