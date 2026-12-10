//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

const (
	firefoxRegPath = `Software\Mozilla\NativeMessagingHosts\` + nativeHostName
	chromeRegPath  = `Software\Google\Chrome\NativeMessagingHosts\` + nativeHostName
	edgeRegPath    = `Software\Microsoft\Edge\NativeMessagingHosts\` + nativeHostName
	braveRegPath   = `Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\` + nativeHostName
)

func ensureExecutable(_ string) error {
	return nil
}

// Windows locks a running .exe against overwrite, but allows renaming it out of the way.
func replaceBinaryFile(newPath, targetPath string) error {
	backupPath := targetPath + ".old"
	_ = os.Remove(backupPath)

	if _, err := os.Stat(targetPath); err == nil {
		if err := os.Rename(targetPath, backupPath); err != nil {
			return fmt.Errorf("move running binary aside: %w", err)
		}
	}
	if err := os.Rename(newPath, targetPath); err != nil {
		// Try to restore original binary if moving new one in fails.
		_ = os.Rename(backupPath, targetPath)
		return fmt.Errorf("move new binary into place: %w", err)
	}
	return nil
}

func setRegKey(regPath, manifestPath string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, regPath, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("create Windows registry key HKCU\\%s: %w", regPath, err)
	}
	defer key.Close()

	if err := key.SetStringValue("", manifestPath); err != nil {
		return fmt.Errorf("write registry value: %w", err)
	}
	fmt.Printf("Registered HKCU\\%s -> %s\n", regPath, manifestPath)
	return nil
}

func registerPlatformHost(ffManifestPath, chromeManifestPath string) error {
	if err := setRegKey(firefoxRegPath, ffManifestPath); err != nil {
		return err
	}
	if chromeManifestPath != "" {
		for _, regPath := range []string{chromeRegPath, edgeRegPath, braveRegPath} {
			if err := setRegKey(regPath, chromeManifestPath); err != nil {
				fmt.Fprintf(os.Stderr, "Warning: %v\n", err)
			}
		}
	}
	return nil
}

func unregisterPlatformHost() error {
	for _, regPath := range []string{firefoxRegPath, chromeRegPath, edgeRegPath, braveRegPath} {
		err := registry.DeleteKey(registry.CURRENT_USER, regPath)
		if err != nil && err != registry.ErrNotExist {
			fmt.Fprintf(os.Stderr, "Warning: delete HKCU\\%s: %v\n", regPath, err)
		}
	}
	return nil
}

// detectPlatformDownloadDir reads the Windows User Shell Folders Downloads GUID.
func detectPlatformDownloadDir() string {
	const shellFolders = `Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`
	const downloadsGUID = `{374DE290-123F-4565-9164-39C4925E467B}`

	key, err := registry.OpenKey(registry.CURRENT_USER, shellFolders, registry.QUERY_VALUE)
	if err == nil {
		defer key.Close()
		if val, _, err := key.GetStringValue(downloadsGUID); err == nil && strings.TrimSpace(val) != "" {
			if expanded, err := registry.ExpandString(val); err == nil && strings.TrimSpace(expanded) != "" {
				return filepath.Clean(expanded)
			}
			return filepath.Clean(val)
		}
	}
	return filepath.Join(getHomeDir(), "Downloads")
}
