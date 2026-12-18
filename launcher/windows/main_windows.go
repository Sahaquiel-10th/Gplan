package main

import (
	"os"
	"syscall"
	"unsafe"
)

func main() {
	url := targetURL(shortcutID)
	if len(os.Args) != 1 || url == "" {
		return
	}
	verb, _ := syscall.UTF16PtrFromString("open")
	target, _ := syscall.UTF16PtrFromString(url)
	open := syscall.NewLazyDLL("shell32.dll").NewProc("ShellExecuteW")
	result, _, _ := open.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(target)), 0, 0, 1)
	if result <= 32 {
		os.Exit(1)
	}
}
