import { spawn, spawnSync } from 'bun';
import { existsSync, mkdirSync, cpSync } from 'fs';
import { join, basename, resolve } from 'path';
import chalk from 'chalk';

// --- Helper Functions ---

function getHomeDirectory(): string {
    return process.env.HOME || process.env.USERPROFILE || '.';
}

const LOG_FILE_PATH = join(getHomeDirectory(), 'ytdlp_connector_ts.log');

/**
 * Logs an error message to a dedicated file for debugging.
 * This is used when we can't communicate with the extension or other fatal errors occur.
 */
async function logError(message: string, error?: unknown) {
    let detail = '';
    if (error) {
        if (error instanceof Error) {
            detail = error.stack || error.message;
        } else {
            detail = String(error);
        }
    }
    const logMessage = `[${new Date().toISOString()}] ${message}${detail ? `\n${detail}` : ''}\n`;
    try {
        await Bun.write(LOG_FILE_PATH, logMessage);
    } catch (writeError) {
        // Last resort if logging to file fails
        console.error("Fatal: Failed to write to log file.", writeError);
    }
}

/**
 * Gets the OS-specific directory for Mozilla native messaging hosts.
 */
function getNativeHostDirectory(): string | null {
    const os = process.platform;
    const home = getHomeDirectory();

    if (os === 'win32') {
        // On Windows, the path is in %APPDATA%\Mozilla...
        return join(process.env.APPDATA || home, 'Mozilla', 'NativeMessagingHosts');
    }
    if (os === 'darwin') {
        // On macOS, it's in ~/Library/Application Support/...
        return join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts');
    }
    if (os === 'linux') {
        // On Linux, it's in ~/.mozilla/...
        return join(home, '.mozilla', 'native-messaging-hosts');
    }

    return null; // Unsupported OS
}

// --- Native Messaging Helpers ---

/**
 * Sends a message to the extension by writing it to stdout.
 * The message is JSON-stringified and prefixed with a 4-byte length.
 */
async function sendMessage(message: object) {
    try {
        const messageString = JSON.stringify(message);
        const messageBuffer = Buffer.from(messageString, 'utf-8');
        const lengthBuffer = Buffer.alloc(4);
        lengthBuffer.writeUInt32LE(messageBuffer.length, 0);

        await Bun.write(Bun.stdout, Buffer.concat([lengthBuffer, messageBuffer]));
    } catch (e) {
        // If we can't send a message, we can't report it to the extension.
        // Log to a file for debugging.
        await logError('Failed to send message', e);
    }
}

/**
 * Reads a single message from the extension from stdin, using a long-lived reader.
 */
async function readMessage(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<any> {
    // Read the 4-byte length prefix
    let lengthBuffer = Buffer.alloc(0);
    while (lengthBuffer.length < 4) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Stream closed before length was read.");
        lengthBuffer = Buffer.concat([lengthBuffer, value]);
    }
    const messageLength = lengthBuffer.readUInt32LE(0);

    // Read the message content
    let messageBuffer = lengthBuffer.subarray(4); // Use any excess from the length read
    while (messageBuffer.length < messageLength) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Stream closed before message was fully read.");
        messageBuffer = Buffer.concat([messageBuffer, value]);
    }

    const messageString = messageBuffer.subarray(0, messageLength).toString('utf-8');
    return JSON.parse(messageString);
}

/**
 * Main loop to continuously listen for messages from the extension.
 */
async function listen() {
    const reader = Bun.stdin.stream().getReader();
    while (true) {
        try {
            const message = await readMessage(reader);
            await logError(`Received message: ${JSON.stringify(message)}`);
            if (message.type === 'download' && message.url) {
                runYtdlp(message.url, message.ytdlpPath, message.ytdlpArgs);
            } else if (message.type === 'cancel') {
                await cancelDownload();
            } else if (message.type === 'shutdown') {
                await sendMessage({ type: 'status', data: 'Connector shutting down.' });
                process.exit(0);
            }
        } catch (e) {
            if (e instanceof Error && e.message.includes('Stream closed')) {
                // This is a normal exit when the browser closes the connection.
                process.exit(0);
            }
            await logError('Error in listen loop', e);
            await sendMessage({ type: 'error', data: `Error reading or processing message: ${(e as Error).message}` });
        }
    }
}

// --- Main Logic ---

let ytdlpProcess: ReturnType<typeof spawn> | null = null;

/**
 * Attempts to update yt-dlp to the latest version.
 * Sends messages to the extension to indicate the status of the update.
 */
async function updateYtdlp() {
    try {
        const proc = spawn({
            cmd: ['yt-dlp', '--update'],
            stdout: 'pipe',
            stderr: 'pipe',
        });

        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();
        const exitCode = await proc.exited;

        if (exitCode === 0) {
            if (stdout.includes('is up to date')) {
                await sendMessage({ type: 'update-status', data: 'yt-dlp is already up to date.' });
            } else {
                await sendMessage({ type: 'update-status', data: 'yt-dlp updated successfully.' });
                await logError(`yt-dlp update output:\n${stdout}`);
            }
        } else {
            const errorMessage = `yt-dlp update failed. Stderr: ${stderr}`;
            await sendMessage({ type: 'error', data: errorMessage });
            await logError(errorMessage);
        }
    } catch (e) {
        const errorMessage = 'Failed to run yt-dlp update command. Make sure yt-dlp is installed and in your system\'s PATH.';
        await sendMessage({ type: 'error', data: errorMessage });
        await logError(errorMessage, e);
    }
}

/**
 * Parses a string of arguments into an array, respecting quotes.
 */
function parseArgs(argsString: string): string[] {
    // This regex splits by spaces, but keeps quoted parts together.
    const regex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
    const args: string[] = [];
    let match;
    while (match = regex.exec(argsString)) {
        // Use the content inside the quotes (group 1 or 2) or the full match.
        args.push(match[1] || match[2] || match[0]);
    }
    return args;
}

/**
 * Spawns a yt-dlp process to download the given URL.
 * It streams output to parse progress and sends messages back to the extension.
 */
function runYtdlp(url: string, ytdlpPath: string = 'yt-dlp', ytdlpArgsStr?: string) {
    if (ytdlpProcess) {
        sendMessage({ type: 'error', data: 'A download is already in progress.' });
        return;
    }

    const downloadsDir = join(getHomeDirectory(), 'Downloads');
    if (!existsSync(downloadsDir)) {
        mkdirSync(downloadsDir, { recursive: true });
    }

    const command = ytdlpPath || 'yt-dlp';
    let args: string[];

    if (ytdlpArgsStr) {
        args = parseArgs(ytdlpArgsStr);
    } else {
        // Default arguments if none are provided
        args = [
            '--newline',
            '--progress',
            '-o',
            join(downloadsDir, '%(title)s.%(ext)s'),
        ];
    }

    ytdlpProcess = spawn({
        cmd: [
            command,
            ...args,
            url,
        ],
        stdout: 'pipe',
        stderr: 'pipe',
    });

    // Asynchronously process stdout to find progress updates
    (async () => {
        if (!ytdlpProcess || !(ytdlpProcess.stdout instanceof ReadableStream)) return;
        for await (const chunk of ytdlpProcess.stdout) {
            const line = new TextDecoder().decode(chunk);
            if (line.includes('[download]') && line.includes('%')) {
                try {
                    const progressMatch = line.match(/(\d+\.?\d*)%/);
                    if (progressMatch && progressMatch[1]) {
                        const progress = parseFloat(progressMatch[1]);
                        await sendMessage({ type: 'progress', data: progress });
                    }
                } catch (e) {
                    await sendMessage({ type: 'error', data: `Error parsing progress: ${(e as Error).message}` });
                }
            }
        }
    })();

    // Asynchronously collect stderr
    let stderrOutput = '';
    (async () => {
        if (!ytdlpProcess || !(ytdlpProcess.stderr instanceof ReadableStream)) return;
        for await (const chunk of ytdlpProcess.stderr) {
            stderrOutput += new TextDecoder().decode(chunk);
        }
    })();


    // Handle process completion
    ytdlpProcess.exited.then(async (exitCode) => {
        ytdlpProcess = null; // Clear the process reference
        if (exitCode === 0) {
            await sendMessage({ type: 'complete', data: `Download completed successfully.` });
            await sendMessage({ type: 'status', data: 'Ready for next download.' });
        } else {
            // Exit code is null if the process was killed
            if (exitCode !== null) {
                await sendMessage({ type: 'error', data: `Download failed. Error: ${stderrOutput}` });
            }
        }
    });
}

/**
 * Stops the currently running yt-dlp process.
 */
async function cancelDownload() {
    if (ytdlpProcess) {
        ytdlpProcess.kill();
        ytdlpProcess = null;
        await sendMessage({ type: 'status', data: 'Download cancelled.' });
    } else {
        await sendMessage({ type: 'status', data: 'No active download to cancel.' });
    }
}


// --- Installation Logic ---

/**
 * Installs the native messaging host by copying the executable and creating a manifest.
 */
async function install() {
    console.log('Installing native messaging host...');
    const hostDir = getNativeHostDirectory();

    if (!hostDir) {
        console.error(`Unsupported operating system: ${process.platform}`);
        process.exit(1);
    }

    if (!existsSync(hostDir)) {
        mkdirSync(hostDir, { recursive: true });
    }

    // This script will be compiled, so process.execPath points to the executable itself.
    const executablePath = resolve(process.execPath);
    const executableName = basename(executablePath);
    const targetExecutablePath = join(hostDir, executableName);

    console.log(`Copying executable to: ${targetExecutablePath}`);
    try {
        cpSync(executablePath, targetExecutablePath, { force: true });
    } catch (error: any) {
        if (error.code === 'EBUSY') {
            console.error(chalk.red('Installation failed because the destination file is currently in use.'));
            console.error(chalk.yellow('Please close all instances of your web browser(s) and run the installer again.'));
            process.exit(1);
        } else {
            console.error(chalk.red(`An unexpected error occurred during installation: ${error.message}`));
            throw error;
        }
    }

    // --- Firefox Manifest ---
    const ffManifest = {
        "name": "ytdlp_connector",
        "description": "Native connector for yt-dlp Firefox extension (Bun)",
        "path": targetExecutablePath,
        "type": "stdio",
        "allowed_extensions": ["ytdlp-downloader@example.com"]
    };
    const ffManifestFile = join(hostDir, 'ytdlp_connector.json');
    console.log(`Writing Firefox manifest to: ${ffManifestFile}`);
    await Bun.write(ffManifestFile, JSON.stringify(ffManifest, null, 2));


    if (process.platform === 'win32') {
        console.log('Creating Windows registry key for Firefox...');
        const ffKeyPath = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\ytdlp_connector";
        const ffProc = spawnSync({
            cmd: ['reg', 'add', ffKeyPath, '/ve', '/d', ffManifestFile, '/f'],
        });
        if (ffProc.exitCode !== 0) {
            console.error('Failed to create Firefox registry key. Please try running as administrator.');
        } else {
            console.log('Firefox registry key created successfully.');
        }
    }

    console.log('Installation completed successfully!');
    console.log('Please restart your browser for the changes to take effect.');
}

// --- Entry Point ---

async function main() {
    const hostDir = getNativeHostDirectory();

    if (!hostDir) {
        const os = process.platform;
        // We are on an unsupported OS, but we can't show a console message if run by Firefox.
        // Log to a file as a last resort for debugging.
        await logError(`Unsupported OS: ${os}`);
        await Bun.sleep(10000);
        process.exit(1);
    }

    // Check if the executable is running from the correct directory.
    // process.execPath is the path to the script/executable being run.
    const currentExecutablePath = resolve(process.execPath);
    const targetExecutablePath = join(hostDir, basename(currentExecutablePath));

    // If the current path doesn't match the target path, it needs to be installed.
    // We compare paths in a case-insensitive way for Windows compatibility.
    if (currentExecutablePath.toLowerCase() !== targetExecutablePath.toLowerCase()) {
        console.log("Native connector is not installed or is running from the wrong location.");
        await install();
        process.exit(0);
    } else {
        // The connector is in the right place, so start the main listener loop.
        try {
            await updateYtdlp();
            await listen();
        } catch (e) {
            await logError('Failed to start listening', e);
            process.exit(1);
        }
    }
}
main();
