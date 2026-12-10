//go:build windows

package main

import (
	"os/exec"
	"strconv"
	"syscall"
	"unicode/utf16"
	"unicode/utf8"
	"unsafe"
)

var procMultiByteToWideChar = kernel32.NewProc("MultiByteToWideChar")

const cpACP = 0 // Windows active ANSI code page (e.g. CP1250 on Polish Windows)

// decodeOSBytes converts raw bytes from Windows subprocess pipes to valid UTF-8.
// If b is already valid UTF-8, returns it as-is; otherwise decodes from the
// system ANSI codepage (CP_ACP, e.g. CP1250 on Polish Windows) via Win32 MultiByteToWideChar.
func decodeOSBytes(b []byte) string {
	if len(b) == 0 || utf8.Valid(b) {
		return string(b)
	}
	n, _, _ := procMultiByteToWideChar.Call(
		cpACP,
		0,
		uintptr(unsafe.Pointer(&b[0])),
		uintptr(len(b)),
		0,
		0,
	)
	if n == 0 {
		return string(b)
	}
	wbuf := make([]uint16, n)
	n2, _, _ := procMultiByteToWideChar.Call(
		cpACP,
		0,
		uintptr(unsafe.Pointer(&b[0])),
		uintptr(len(b)),
		uintptr(unsafe.Pointer(&wbuf[0])),
		n,
	)
	if n2 == 0 {
		return string(b)
	}
	return string(utf16.Decode(wbuf[:n2]))
}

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
