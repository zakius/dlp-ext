//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

func configureChildCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	// Kill entire process group (yt-dlp + ffmpeg + deno).
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	_ = cmd.Process.Kill()
}

func decodeOSBytes(b []byte) string {
	return string(b)
}
