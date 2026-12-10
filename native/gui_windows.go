//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

var (
	user32          = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW = user32.NewProc("MessageBoxW")
	kernel32        = syscall.NewLazyDLL("kernel32.dll")
	procGetUILang   = kernel32.NewProc("GetUserDefaultUILanguage")
)

const (
	mbOK              = 0x00000000
	mbIconError       = 0x00000010
	mbIconInformation = 0x00000040
	mbSetForeground   = 0x00010000
)

func isPolishLocale() bool {
	r, _, _ := procGetUILang.Call()
	// Primary language ID for Polish is 0x15 (LANG_POLISH).
	return (r & 0x3FF) == 0x15
}

func hasDesktopDisplay() bool { return true }

type guiProgressSession struct{}

func startGUIProgress(_, _ string) *guiProgressSession { return nil }
func (*guiProgressSession) Update(_ int, _ string)     {}
func (*guiProgressSession) Close()                     {}

func showGUIDialog(title, message string, isError bool) {
	tPtr, err1 := syscall.UTF16PtrFromString(title)
	mPtr, err2 := syscall.UTF16PtrFromString(message)
	if err1 != nil || err2 != nil {
		return
	}
	flags := uintptr(mbOK | mbSetForeground | mbIconInformation)
	if isError {
		flags = uintptr(mbOK | mbSetForeground | mbIconError)
	}
	_, _, _ = procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(mPtr)),
		uintptr(unsafe.Pointer(tPtr)),
		flags,
	)
}
