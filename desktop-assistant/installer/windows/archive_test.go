package main

import (
	"archive/zip"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func sample(t *testing.T, extra string) *zip.Reader {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	list := []string{managerName, "agent.mjs", "codex.mjs", "config.mjs", "runtime/node.exe", "runtime/bin/codex.exe",
		"runtime/codex-package.json", "runtime/codex-resources/codex-command-runner.exe"}
	if extra != "" {
		list = append(list, extra)
	}
	for _, name := range list {
		e, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := e.Write([]byte("ok")); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	return z
}
func TestExtraction(t *testing.T) {
	for _, name := range []string{"runtime/../escape", "./agent.mjs", "runtime\\other", "runtime/a:b", "runtime/Node.exe", "runtime/ab. ", "unknown.key"} {
		if _, _, err := files(sample(t, name)); err == nil {
			t.Fatalf("accepted %q", name)
		}
	}
	z := sample(t, "runtime/link")
	z.File[len(z.File)-1].SetMode(os.ModeSymlink | 0777)
	if _, _, err := files(z); err == nil {
		t.Fatal("accepted symlink")
	}
	z = sample(t, "runtime/large")
	z.File[len(z.File)-1].UncompressedSize64 = maxBytes + 1
	if _, _, err := files(z); err == nil {
		t.Fatal("accepted oversized entry")
	}
	z = sample(t, "")
	list, size, err := files(z)
	if err != nil || size == 0 {
		t.Fatal(err)
	}
	d := t.TempDir()
	for _, f := range list {
		if err := unpack(f, d); err != nil {
			t.Fatal(err)
		}
	}
	if err := unpack(list[0], d); err == nil {
		t.Fatal("overwrote existing file")
	}
	if data, err := os.ReadFile(filepath.Join(d, "runtime", "bin", "codex.exe")); err != nil || string(data) != "ok" {
		t.Fatal("missing CLI")
	}
}

func TestBuiltPackage(t *testing.T) {
	path := os.Getenv("XX_TEST_EXE")
	if path == "" {
		t.Skip("run build.mjs to inspect packaged executable")
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	length, _ := strconv.ParseInt(os.Getenv("XX_TEST_SIZE"), 10, 64)
	z, err := payload(f, length, os.Getenv("XX_TEST_SHA256"))
	if err != nil {
		t.Fatal(err)
	}
	list, _, err := files(z)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range list {
		stream, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		_, err = io.Copy(io.Discard, stream)
		if err != nil {
			t.Fatal(entry.Name, err)
		}
		stream.Close()
	}
	if _, err = payload(f, length, "invalid"); err == nil {
		t.Fatal("corrupt payload accepted")
	}
}
