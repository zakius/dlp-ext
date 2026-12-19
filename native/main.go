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

func stdinIsPipe() bool {
	fi, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	return fi.Mode()&os.ModeNamedPipe != 0
}

func isBrowserLaunch(args []string) bool {
	// Firefox passes the manifest JSON path and extension ID;
	// Chromium passes "chrome-extension://<id>/".
	for _, a := range args {
		if a == extensionID ||
			strings.HasPrefix(a, "chrome-extension://") ||
			strings.HasSuffix(strings.ToLower(a), nativeHostName+".json") {
			return true
		}
	}
	// Only infer browser launch from stdin when stdin is an actual pipe AND
	// we are running from the installed host directory (so double-clicking
	// in a file manager where stdin is /dev/null runs the GUI installer).
	return stdinIsPipe() && isRunningFromInstalledDir()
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

	removeStaleJobFiles()
	proto := NewProtocol(os.Stdin, os.Stdout)
	manager := NewDownloadManager(proto)
	defer manager.Close()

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
			if errors.Is(err, errMessageTooLarge) {
				continue
			}
			return
		}

		switch msg.Type {
		case "hello":
			tools := DetectToolsFast(msg.YtdlpPath)
			_ = proto.Send(map[string]any{
				"type":               "hello_ack",
				"version":            ConnectorVersion,
				"defaultDownloadDir": defaultDownloadDir(),
				"tools":              tools,
				"activeDownloads":    manager.ActiveIDs(),
			})
			manager.WarmSpare(ctx, tools)

		case "download":
			manager.Start(ctx, msg)

		case "log":
			LogInfo("%s", msg.Message)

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
				if res.Status == "updated" {
					manager.WarmSpare(ctx, DetectToolsFast(ytPath))
				}
				_ = proto.Send(map[string]any{
					"type":    "update_status",
					"status":  res.Status,
					"code":    res.Code,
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
						"code":    "connector_update_failed",
						"message": err.Error(),
					})
					return
				}
				if !info.Available {
					_ = proto.Send(map[string]any{
						"type":    "self_update_result",
						"status":  "up_to_date",
						"code":    "connector_up_to_date",
						"version": ConnectorVersion,
						"message": "Connector is already up to date.",
					})
					return
				}
				_ = proto.Send(map[string]any{
					"type":            "self_update_result",
					"status":          "updated",
					"code":            "connector_updated",
					"version":         info.LatestVersion,
					"restartRequired": true,
					"message":         fmt.Sprintf("Connector updated to v%s. Reconnecting...", info.LatestVersion),
				})
				// Exit cleanly so Firefox spawns the updated binary on the next message.
				if len(manager.ActiveIDs()) == 0 {
					os.Exit(0)
				}
			}()

		case "update_chromium_ext":
			targetDir := msg.Path
			go func() {
				onProgress := func(tool, stage string, percent int, message string) {
					_ = proto.Send(map[string]any{
						"type":    "setup_progress",
						"action":  "ext-update",
						"tool":    tool,
						"stage":   stage,
						"percent": percent,
						"message": message,
					})
				}
				newVer, err := UpdateChromiumExtension(ctx, targetDir, onProgress)
				if err != nil {
					_ = proto.Send(map[string]any{
						"type":    "ext_update_result",
						"status":  "error",
						"code":    "ext_update_failed",
						"message": err.Error(),
					})
					return
				}
				_ = proto.Send(map[string]any{
					"type":    "ext_update_result",
					"status":  "updated",
					"code":    "ext_updated",
					"version": newVer,
					"message": fmt.Sprintf("Extension updated to v%s.", newVer),
				})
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
						"code":    "setup_failed",
						"message": err.Error(),
						"actions": actions,
					})
					return
				}
				tools := DetectTools(ctx, ytPath)
				_ = proto.Send(map[string]any{
					"type":    "setup_result",
					"status":  "ok",
					"code":    "setup_ok",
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

func runInteractiveInstall(chromeID string, withDeps bool, rtName string, useGUI bool) {
	pl := isPolishLocale()
	title := "yt-dlp Downloader"
	if pl {
		title = "Pobieracz yt-dlp"
	}

	var guiProg *guiProgressSession
	if useGUI {
		initMsg := "Installing native connector..."
		if pl {
			initMsg = "Instalowanie konektora natywnego..."
		}
		guiProg = startGUIProgress(title, initMsg)
	}

	reportProgress := func(tool, stage string, percent int, message string) {
		cliProgress(tool, stage, percent, message)
		if guiProg != nil {
			guiProg.Update(percent, message)
		}
	}

	fmt.Printf("=== ytdlp-connector v%s Installer ===\n\n", ConnectorVersion)
	fmt.Println("[1/2] Installing native connector & browser manifest...")
	if guiProg != nil {
		step1 := "Installing native connector..."
		if pl {
			step1 = "Instalowanie konektora i manifestu przeglądarki..."
		}
		guiProg.Update(10, step1)
	}

	if err := Install(chromeID); err != nil {
		guiProg.Close()
		fmt.Fprintf(os.Stderr, "\nInstall failed: %v\n", err)
		if useGUI {
			errMsg := fmt.Sprintf("Installation failed:\n%v", err)
			if pl {
				errMsg = fmt.Sprintf("Instalacja nie powiodła się:\n%v", err)
			}
			showGUIDialog(title, errMsg, true)
		}
		pauseOnWindowsIfInteractive()
		os.Exit(1)
	}

	var summaryLines []string
	var depWarn error
	if withDeps {
		fmt.Println("\n[2/2] Checking & installing yt-dlp and JS runtime...")
		if guiProg != nil {
			step2 := "Checking & installing yt-dlp and Deno..."
			if pl {
				step2 = "Sprawdzanie i instalowanie yt-dlp oraz Deno..."
			}
			guiProg.Update(25, step2)
		}
		actions, err := SetupDependencies(context.Background(), "", rtName, reportProgress)
		for _, act := range actions {
			fmt.Println("  ✓", act)
			if pl {
				act = strings.Replace(act, "Installed yt-dlp ->", "Zainstalowano yt-dlp →", 1)
				act = strings.Replace(act, "yt-dlp already present ->", "yt-dlp jest już zainstalowany →", 1)
				act = strings.Replace(act, "Installed deno ->", "Zainstalowano deno →", 1)
				act = strings.Replace(act, "Installed quickjs ->", "Zainstalowano quickjs →", 1)
				act = strings.Replace(act, "JS runtime already present", "Środowisko JS jest już zainstalowane", 1)
			}
			summaryLines = append(summaryLines, "• "+act)
		}
		if err != nil {
			depWarn = err
			fmt.Fprintf(os.Stderr, "\nDependency setup warning: %v\n", err)
			fmt.Println("You can finish setup later from the extension popup or by running `ytdlp_connector setup`.")
		}
	}

	guiProg.Close()
	fmt.Println("\n✓ All done! If the extension doesn't connect right away, you may need to restart your browser.")

	if useGUI {
		var msg string
		if pl {
			msg = fmt.Sprintf("Instalacja zakończona pomyślnie (v%s)!\n\nJeśli wtyczka nie połączy się od razu, może być konieczny restart przeglądarki.", ConnectorVersion)
			if depWarn != nil {
				msg += fmt.Sprintf("\n\nUwaga: nie udało się pobrać wszystkich narzędzi (%v). Możesz dokończyć to z poziomu wtyczki.", depWarn)
			}
		} else {
			msg = fmt.Sprintf("Installation completed successfully (v%s)!\n\nIf the extension doesn't connect right away, you may need to restart your browser.", ConnectorVersion)
			if depWarn != nil {
				msg += fmt.Sprintf("\n\nNote: some dependencies could not be downloaded (%v). You can finish setup from the extension popup.", depWarn)
			}
		}
		if len(summaryLines) > 0 {
			msg += "\n\n" + strings.Join(summaryLines, "\n")
		}
		showGUIDialog(title, msg, false)
	}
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
			runInteractiveInstall(chromeID, withDeps, parseRuntimeFlag(args[1:]), !stdinIsTerminal())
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

	// Double-clicked or run directly outside the installed directory: auto-install with dependencies + GUI feedback!
	if !isRunningFromInstalledDir() {
		runInteractiveInstall("", true, DefaultManagedRuntime, true)
		return
	}

	printUsage()
}
