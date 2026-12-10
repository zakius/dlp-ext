package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
)

// ConnectorVersion can be overridden at build time via -ldflags="-X main.ConnectorVersion=x.y.z".
var ConnectorVersion = "2.0.0"

func stdinIsTerminal() bool {
	fi, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	return fi.Mode()&os.ModeCharDevice != 0
}

func isBrowserLaunch(args []string) bool {
	// Firefox passes the manifest JSON path and extension ID;
	// Chromium passes "chrome-extension://<id>/". Both connect stdin to a pipe.
	for _, a := range args {
		if a == extensionID ||
			strings.HasPrefix(a, "chrome-extension://") ||
			strings.HasSuffix(strings.ToLower(a), nativeHostName+".json") {
			return true
		}
	}
	return !stdinIsTerminal()
}

func printUsage() {
	fmt.Printf(`ytdlp-connector %s — Native messaging host for the yt-dlp browser extension (Firefox & Chromium)

Usage:
  ytdlp-connector install [--with-deps] [--chrome-id=<id>]
                                               Install binary and browser native messaging manifests
  ytdlp-connector uninstall                    Remove manifests, registry entries, and installed binary
  ytdlp-connector setup [--runtime=deno|quickjs]
                                               Download missing yt-dlp and JS runtime (default: %s)
  ytdlp-connector doctor                       Check yt-dlp, ffmpeg, JS runtime, and manifests
  ytdlp-connector update                       Update yt-dlp and managed JS runtime (e.g. Deno)
  ytdlp-connector self-update                  Update ytdlp-connector itself from GitHub Releases
  ytdlp-connector version                      Print connector version

When launched by Firefox or Chromium (piped stdin), it automatically runs in native messaging host mode.
`, ConnectorVersion, DefaultManagedRuntime)
}

func runNativeHost() {
	cleanupOldBinary()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	proto := NewProtocol(os.Stdin, os.Stdout)
	manager := NewDownloadManager(proto)
	defer manager.CancelAll()

	LogInfo("Native host started (version %s)", ConnectorVersion)

	for {
		msg, err := proto.ReadMessage()
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				LogInfo("Browser closed native messaging pipe; exiting.")
				return
			}
			LogError("Failed to read message: %v", err)
			_ = proto.Send(map[string]any{
				"type":  "status",
				"error": fmt.Sprintf("Failed to read message: %v", err),
			})
			return
		}

		switch msg.Type {
		case "hello":
			tools := DetectTools(ctx, msg.YtdlpPath)
			_ = proto.Send(map[string]any{
				"type":               "hello_ack",
				"version":            ConnectorVersion,
				"defaultDownloadDir": defaultDownloadDir(),
				"tools":              tools,
				"activeDownloads":    manager.ActiveIDs(),
			})

		case "download":
			manager.Start(ctx, msg)

		case "cancel":
			if manager.Cancel(msg.ID) {
				_ = proto.Send(map[string]any{
					"type":    "status",
					"message": "Cancellation requested.",
				})
			}

		case "open_folder":
			if err := OpenFolder(msg.Path); err != nil {
				LogWarn("Failed to open folder %q: %v", msg.Path, err)
			}

		case "check_update":
			ytPath := msg.YtdlpPath
			force := msg.Force
			go func() {
				res := UpdateAllTools(ctx, ytPath, force)
				_ = proto.Send(map[string]any{
					"type":    "update_status",
					"status":  res.Status,
					"message": res.Message,
				})
			}()

		case "check_connector_update":
			go func() {
				info := CheckConnectorUpdate(ctx)
				_ = proto.Send(map[string]any{
					"type": "connector_update_info",
					"info": info,
				})
			}()

		case "self_update":
			go func() {
				onProgress := func(tool, stage string, percent int, message string) {
					_ = proto.Send(map[string]any{
						"type":    "setup_progress",
						"action":  "self-update",
						"tool":    tool,
						"stage":   stage,
						"percent": percent,
						"message": message,
					})
				}
				info, err := SelfUpdate(ctx, onProgress)
				if err != nil {
					_ = proto.Send(map[string]any{
						"type":    "self_update_result",
						"status":  "error",
						"message": err.Error(),
					})
					return
				}
				if !info.Available {
					_ = proto.Send(map[string]any{
						"type":    "self_update_result",
						"status":  "up_to_date",
						"version": ConnectorVersion,
						"message": "Connector is already up to date.",
					})
					return
				}
				_ = proto.Send(map[string]any{
					"type":            "self_update_result",
					"status":          "updated",
					"version":         info.LatestVersion,
					"restartRequired": true,
					"message":         fmt.Sprintf("Connector updated to v%s. Reconnecting...", info.LatestVersion),
				})
				// Exit cleanly so Firefox spawns the updated binary on the next message.
				if len(manager.ActiveIDs()) == 0 {
					os.Exit(0)
				}
			}()

		case "setup_tools":
			ytPath := msg.YtdlpPath
			rtName := msg.Runtime
			go func() {
				onProgress := func(tool, stage string, percent int, message string) {
					_ = proto.Send(map[string]any{
						"type":    "setup_progress",
						"action":  "setup-tools",
						"tool":    tool,
						"stage":   stage,
						"percent": percent,
						"message": message,
					})
				}
				actions, err := SetupDependencies(ctx, ytPath, rtName, onProgress)
				if err != nil {
					_ = proto.Send(map[string]any{
						"type":    "setup_result",
						"status":  "error",
						"message": err.Error(),
						"actions": actions,
					})
					return
				}
				tools := DetectTools(ctx, ytPath)
				_ = proto.Send(map[string]any{
					"type":    "setup_result",
					"status":  "ok",
					"actions": actions,
					"tools":   tools,
					"message": strings.Join(actions, "; "),
				})
			}()

		case "get_diagnostics":
			report := FormatDoctorReport(ctx, msg.YtdlpPath)
			_ = proto.Send(map[string]any{
				"type":    "diagnostics",
				"report":  report,
				"logTail": ReadLogTail(60),
			})

		case "shutdown", "shutdown-native-app":
			manager.CancelAll()
			_ = proto.Send(map[string]any{
				"type":    "status",
				"message": "Connector shutting down.",
			})
			LogInfo("Shutdown requested by extension.")
			return

		default:
			LogWarn("Unknown message type: %q", msg.Type)
		}
	}
}

func parseFlagValue(args []string, prefix string) string {
	for _, a := range args {
		if strings.HasPrefix(a, prefix) {
			return strings.TrimPrefix(a, prefix)
		}
	}
	return ""
}

func parseRuntimeFlag(args []string) string {
	if v := parseFlagValue(args, "--runtime="); v != "" {
		return v
	}
	return DefaultManagedRuntime
}

func cliProgress(tool, stage string, percent int, message string) {
	if stage == "downloading" {
		fmt.Printf("\r%-65s", message)
		if percent >= 100 {
			fmt.Println()
		}
	} else {
		fmt.Println(message)
	}
}

func pauseOnWindowsIfInteractive() {
	if runtime.GOOS == "windows" && stdinIsTerminal() {
		fmt.Print("\nPress Enter to close...")
		_, _ = bufio.NewReader(os.Stdin).ReadBytes('\n')
	}
}

func runInteractiveInstall(chromeID string, withDeps bool, rtName string) {
	fmt.Printf("=== ytdlp-connector v%s Installer ===\n\n", ConnectorVersion)
	fmt.Println("[1/2] Installing native connector & browser manifest...")
	if err := Install(chromeID); err != nil {
		fmt.Fprintf(os.Stderr, "\nInstall failed: %v\n", err)
		pauseOnWindowsIfInteractive()
		os.Exit(1)
	}

	if withDeps {
		fmt.Println("\n[2/2] Checking & installing yt-dlp and JS runtime...")
		actions, err := SetupDependencies(context.Background(), "", rtName, cliProgress)
		for _, act := range actions {
			fmt.Println("  ✓", act)
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "\nDependency setup warning: %v\n", err)
			fmt.Println("You can finish setup later from the extension popup or by running `ytdlp_connector setup`.")
		}
	}

	fmt.Println("\n✓ All done! Please restart Firefox/Chrome if it was already open.")
	pauseOnWindowsIfInteractive()
}

func main() {
	cleanupOldBinary()
	args := os.Args[1:]

	if len(args) > 0 {
		switch args[0] {
		case "install", "--install":
			chromeID := parseFlagValue(args[1:], "--chrome-id=")
			withDeps := false
			for _, a := range args[1:] {
				if a == "--with-deps" {
					withDeps = true
				}
			}
			runInteractiveInstall(chromeID, withDeps, parseRuntimeFlag(args[1:]))
			return

		case "uninstall", "--uninstall":
			if err := Uninstall(); err != nil {
				fmt.Fprintf(os.Stderr, "Uninstall failed: %v\n", err)
				pauseOnWindowsIfInteractive()
				os.Exit(1)
			}
			pauseOnWindowsIfInteractive()
			return

		case "setup", "--setup":
			fmt.Println("Checking & installing yt-dlp and JS runtime...")
			actions, err := SetupDependencies(context.Background(), "", parseRuntimeFlag(args[1:]), cliProgress)
			for _, act := range actions {
				fmt.Println("  ✓", act)
			}
			if err != nil {
				fmt.Fprintf(os.Stderr, "Setup failed: %v\n", err)
				pauseOnWindowsIfInteractive()
				os.Exit(1)
			}
			pauseOnWindowsIfInteractive()
			return

		case "doctor", "--doctor":
			fmt.Print(FormatDoctorReport(context.Background(), ""))
			return

		case "update", "--update":
			res := UpdateAllTools(context.Background(), "", true)
			fmt.Printf("[%s] %s\n", res.Status, res.Message)
			if res.Status == "error" {
				os.Exit(1)
			}
			return

		case "self-update", "--self-update":
			info, err := SelfUpdate(context.Background(), cliProgress)
			if err != nil {
				fmt.Fprintf(os.Stderr, "Self-update failed: %v\n", err)
				os.Exit(1)
			}
			if !info.Available {
				fmt.Printf("ytdlp-connector v%s is already up to date.\n", ConnectorVersion)
				return
			}
			fmt.Printf("Updated ytdlp-connector v%s -> v%s.\n", ConnectorVersion, info.LatestVersion)
			return

		case "version", "--version", "-v":
			fmt.Println(ConnectorVersion)
			return

		case "help", "--help", "-h":
			printUsage()
			return
		}
	}

	if isBrowserLaunch(args) {
		runNativeHost()
		return
	}

	// Double-clicked or run directly outside the installed directory: auto-install with dependencies!
	if !isRunningFromInstalledDir() {
		runInteractiveInstall("", true, DefaultManagedRuntime)
		return
	}

	printUsage()
}
