import { spawnSync } from 'bun';
import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import chalk from 'chalk';

// --- Configuration ---
const extensionDir = 'extension';
const artifactsDir = 'dist';
const manifestPath = join(extensionDir, 'manifest.json');

// --- Argument Parsing ---
const args = process.argv.slice(2);
const sign = args.includes('--sign');
const versionBumpArg = args.find(arg => arg.startsWith('--version-bump='))?.split('=')[1] || 'patch';

if (!['major', 'minor', 'patch'].includes(versionBumpArg)) {
    console.error(chalk.red("Invalid version bump type. Use 'major', 'minor', or 'patch'."));
    process.exit(1);
}

// --- Prerequisite Check ---
async function commandExists(command: string) {
    const { exitCode } = spawnSync({
        cmd: [process.platform === 'win32' ? 'where' : 'which', command],
        stdout: 'ignore',
        stderr: 'ignore'
    });
    return exitCode === 0;
}

console.log(chalk.blue('Checking for required tools...'));
const requiredTools = {
    'git': 'git',
    'web-ext': 'web-ext (npm install --global web-ext)',
    'yt-dlp': 'yt-dlp (see yt-dlp installation guide)'
};

const missingTools: string[] = [];
for (const [cmd, name] of Object.entries(requiredTools)) {
    if (!await commandExists(cmd)) {
        missingTools.push(name);
    }
}

if (missingTools.length > 0) {
    console.error(chalk.red(`The following required tools are not found: ${missingTools.join(', ')}`));
    console.error(chalk.red("Please install them and ensure they are in your system's PATH."));
    process.exit(1);
}
console.log(chalk.green('All required tools are present.'));

// --- Build Extension ---
console.log(chalk.blue('Building extension...'));
if (!existsSync(artifactsDir)) {
    mkdirSync(artifactsDir);
}
const buildResult = spawnSync(
    ['web-ext', 'build', '--source-dir', extensionDir, '--artifacts-dir', artifactsDir, '--overwrite-dest'],
    {
        stdio: ['ignore', 'inherit', 'inherit'],
    }
);
if (buildResult.exitCode !== 0) {
    console.error(chalk.red('Extension build failed.'));
    process.exit(1);
}
console.log(chalk.green('Extension built successfully.'));

// --- Sign Extension (Optional) ---
if (sign) {
    // --- Version Bumping ---
    console.log(chalk.blue('Bumping manifest version...'));
    const manifest = await Bun.file(manifestPath).json();
    const oldVersion = manifest.version;
    const [major, minor, patch] = oldVersion.split('.').map(Number);

    let newVersion: string = oldVersion;
    switch (versionBumpArg) {
        case 'major':
            newVersion = `${major + 1}.0.0`;
            break;
        case 'minor':
            newVersion = `${major}.${minor + 1}.0`;
            break;
        case 'patch':
            newVersion = `${major}.${minor}.${patch + 1}`;
            break;
    }

    manifest.version = newVersion;
    await Bun.write(manifestPath, JSON.stringify(manifest, null, 2));
    console.log(chalk.cyan(`Version bumped from ${oldVersion} to ${newVersion}`));

    console.log(chalk.blue('Signing extension...'));
    console.log(chalk.yellow('Make sure you have your AMO API keys configured for web-ext.'));
    const signResult = spawnSync(
        ['web-ext', 'sign', '--source-dir', extensionDir, '--artifacts-dir', artifactsDir],
        {
            stdio: ['ignore', 'inherit', 'inherit'],
        }
    );
    if (signResult.exitCode !== 0) {
        console.error(chalk.red('Extension signing failed.'));
        process.exit(1);
    }
    console.log(chalk.green('Extension signed successfully.'));
} else {
    console.log(chalk.yellow('Skipping signing. Use the --sign flag to enable it.'));
}

// --- Build Native Connector ---
function buildNativeConnectors() {
    console.log(chalk.magentaBright('\nBuilding native connectors for all platforms...'));

    const source = join('native', 'ytdlp_connector.ts');
    const nativeOutputDir = join(artifactsDir, 'native');

    if (!existsSync(nativeOutputDir)) {
        mkdirSync(nativeOutputDir, { recursive: true });
    }

    const targets = [
        { target: 'bun-linux-x64', outfile: 'ytdlp_connector_linux_x64' },
        { target: 'bun-linux-arm64', outfile: 'ytdlp_connector_linux_arm64' },
        { target: 'bun-windows-x64', outfile: 'ytdlp_connector_windows_x64.exe' },
        { target: 'bun-darwin-x64', outfile: 'ytdlp_connector_macos_x64' },
        { target: 'bun-darwin-arm64', outfile: 'ytdlp_connector_macos_arm64' },
    ];

    for (const { target, outfile } of targets) {
        console.log(chalk.cyan(`Building for ${target}...`));
        const buildCmd = [
            'bun', 'build', source,
            '--compile', '--minify',
            '--target', target,
            '--outfile', join(nativeOutputDir, outfile)
        ];

        const connectorBuildResult = spawnSync(buildCmd, {
            stdio: ['ignore', 'inherit', 'inherit'],
        });

        if (connectorBuildResult.exitCode !== 0) {
            console.error(chalk.red(`Native connector build for ${target} failed.`));
            // Decide if you want to exit on first failure or continue
            // process.exit(1);
        } else {
            console.log(chalk.green(`Successfully built for ${target} -> ${join(nativeOutputDir, outfile)}`));
        }
    }
    console.log(chalk.green(`\nAll native connectors built successfully in '${nativeOutputDir}'.`));
}

buildNativeConnectors();

console.log(chalk.green('\nBuild process completed.'));
