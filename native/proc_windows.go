//go:build windows

package main

import (
	"os/exec"
	"strconv"
	"syscall"
)

func configureChildCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow: true,
	}
}

func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	// On Windows, yt-dlp.exe (PyInstaller) spawns a child yt-dlp.exe + ffmpeg.exe + deno.exe.
	// taskkill /F /T kills the entire process tree immediately so pipes close right away.
	tk := exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(pid))
	tk.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = tk.Run()
	_ = cmd.Process.Kill()
}
