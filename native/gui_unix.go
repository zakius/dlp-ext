//go:build !windows

package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

func isPolishLocale() bool {
	for _, k := range []string{"LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"} {
		v := strings.ToLower(os.Getenv(k))
		if strings.HasPrefix(v, "pl") {
			return true
		}
	}
	return false
}

func hasDesktopDisplay() bool {
	if runtime.GOOS == "darwin" {
		return true
	}
	return os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != ""
}

type guiProgressSession struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
}

func startGUIProgress(title, initialText string) *guiProgressSession {
	if !hasDesktopDisplay() {
		return nil
	}
	if runtime.GOOS == "linux" {
		if z, err := exec.LookPath("zenity"); err == nil {
			cmd := exec.Command(z, "--progress", "--title="+title, "--text="+initialText, "--percentage=0", "--auto-close", "--no-cancel", "--width=420")
			stdin, err := cmd.StdinPipe()
			if err == nil && cmd.Start() == nil {
				return &guiProgressSession{cmd: cmd, stdin: stdin}
			}
		}
		if ns, err := exec.LookPath("notify-send"); err == nil {
			_ = exec.Command(ns, "-a", title, title, initialText).Run()
		}
	}
	return nil
}

func (g *guiProgressSession) Update(percent int, text string) {
	if g == nil || g.stdin == nil {
		return
	}
	if percent < 0 {
		percent = 0
	}
	if percent > 99 {
		percent = 99
	}
	_, _ = fmt.Fprintf(g.stdin, "# %s\n%d\n", text, percent)
}

func (g *guiProgressSession) Close() {
	if g == nil {
		return
	}
	if g.stdin != nil {
		_, _ = fmt.Fprintln(g.stdin, "100")
		_ = g.stdin.Close()
	}
	if g.cmd != nil {
		_ = g.cmd.Wait()
	}
}

func showGUIDialog(title, message string, isError bool) {
	if !hasDesktopDisplay() {
		return
	}

	if runtime.GOOS == "darwin" {
		escapedMsg := strings.ReplaceAll(message, `"`, `\"`)
		escapedTitle := strings.ReplaceAll(title, `"`, `\"`)
		icon := "note"
		if isError {
			icon = "stop"
		}
		script := fmt.Sprintf(`display dialog "%s" with title "%s" buttons {"OK"} default button "OK" with icon %s`, escapedMsg, escapedTitle, icon)
		_ = exec.Command("osascript", "-e", script).Run()
		return
	}

	// Linux: prefer kdialog or zenity, fall back to notify-send
	if k, err := exec.LookPath("kdialog"); err == nil {
		flag := "--msgbox"
		if isError {
			flag = "--error"
		}
		_ = exec.Command(k, "--title", title, flag, message).Run()
		return
	}
	if z, err := exec.LookPath("zenity"); err == nil {
		flag := "--info"
		if isError {
			flag = "--error"
		}
		_ = exec.Command(z, flag, "--title="+title, "--text="+message, "--width=420").Run()
		return
	}
	if ns, err := exec.LookPath("notify-send"); err == nil {
		urgency := "normal"
		if isError {
			urgency = "critical"
		}
		_ = exec.Command(ns, "-u", urgency, "-a", title, title, message).Run()
	}
}
