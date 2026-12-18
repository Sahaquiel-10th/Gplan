package main

import (
	"archive/zip"
	"crypto/sha256"
	"debug/pe"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const maxBytes = 1 << 30
const managerName = "Xiaoxiang.exe"

var corrupt = errors.New("安装包损坏或不完整，请从小象工作台重新下载。")

// Authenticode stores its certificate after the payload. The build pads before
// the zip, so a future signature does not alter our embedded archive boundaries.
func payload(file *os.File, length int64, digest string) (*zip.Reader, error) {
	info, err := file.Stat()
	if err != nil || length <= 0 || length > maxBytes {
		return nil, corrupt
	}
	end := info.Size()
	exe, err := pe.NewFile(file)
	if err != nil {
		return nil, corrupt
	}
	defer exe.Close()
	h, ok := exe.OptionalHeader.(*pe.OptionalHeader64)
	if !ok || exe.Machine != pe.IMAGE_FILE_MACHINE_AMD64 || h.Subsystem != pe.IMAGE_SUBSYSTEM_WINDOWS_GUI {
		return nil, corrupt
	}
	if cert := h.DataDirectory[pe.IMAGE_DIRECTORY_ENTRY_SECURITY]; cert.Size > 0 {
		if int64(cert.VirtualAddress)+int64(cert.Size) != end {
			return nil, corrupt
		}
		end = int64(cert.VirtualAddress)
	}
	if length >= end {
		return nil, corrupt
	}
	part := io.NewSectionReader(file, end-length, length)
	checksum := sha256.New()
	if n, err := io.Copy(checksum, part); err != nil || n != length || hex.EncodeToString(checksum.Sum(nil)) != digest {
		return nil, corrupt
	}
	return zip.NewReader(part, length)
}

func files(z *zip.Reader) ([]*zip.File, uint64, error) {
	required := map[string]bool{
		managerName: true, "agent.mjs": true, "codex.mjs": true, "config.mjs": true,
		"runtime/node.exe": true, "runtime/bin/codex.exe": true,
		"runtime/codex-package.json": true, "runtime/codex-resources/codex-command-runner.exe": true,
	}
	var out []*zip.File
	var size uint64
	seen := make(map[string]bool)
	if len(z.File) > 2048 {
		return nil, 0, corrupt
	}
	for _, entry := range z.File {
		name := strings.TrimSuffix(entry.Name, "/")
		key := strings.ToLower(name)
		if name == "." || !fs.ValidPath(name) || !filepath.IsLocal(name) || strings.ContainsAny(name, "\\:\x00") ||
			seen[key] || (!required[name] && name != "runtime" && !strings.HasPrefix(name, "runtime/")) {
			return nil, 0, corrupt
		}
		for _, component := range strings.Split(name, "/") {
			if component != strings.TrimRight(component, " .") {
				return nil, 0, corrupt
			}
		}
		seen[key] = true
		if entry.Mode()&os.ModeSymlink != 0 {
			return nil, 0, corrupt
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		if !entry.Mode().IsRegular() || entry.UncompressedSize64 > maxBytes-size {
			return nil, 0, corrupt
		}
		if required[name] && entry.UncompressedSize64 == 0 {
			return nil, 0, corrupt
		}
		size += entry.UncompressedSize64
		delete(required, name)
		out = append(out, entry)
	}
	if len(required) > 0 {
		return nil, 0, corrupt
	}
	return out, size, nil
}

func unpack(entry *zip.File, dest string) error {
	target := filepath.Join(dest, filepath.FromSlash(entry.Name))
	if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		return err
	}
	in, err := entry.Open()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, in)
	closeErr := out.Close()
	if err != nil || n != int64(entry.UncompressedSize64) {
		return corrupt
	}
	return closeErr
}
