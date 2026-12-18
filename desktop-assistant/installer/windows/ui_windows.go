package main

import (
	"errors"
	"path/filepath"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var user = windows.NewLazySystemDLL("user32.dll")
var shell = windows.NewLazySystemDLL("shell32.dll")
var create = user.NewProc("CreateWindowExW")
var destroy = user.NewProc("DestroyWindow")
var post = user.NewProc("PostMessageW")
var notify = shell.NewProc("Shell_NotifyIconW")

const wake = 0x8001
const finished = 0x8002

type point struct{ x, y int32 }
type message struct {
	window         uintptr
	number         uint32
	wparam, lparam uintptr
	time           uint32
	pt             point
	private        uint32
}
type windowClass struct {
	style                              uint32
	fn                                 uintptr
	extra, winExtra                    int32
	instance, icon, cursor, background uintptr
	menu, class                        *uint16
}
type iconData struct {
	size                uint32
	hwnd                uintptr
	id, flags, callback uint32
	icon                uintptr
	tip                 [128]uint16
	state, mask         uint32
	info                [256]uint16
	timeout             uint32
	heading             [64]uint16
	infoFlags           uint32
	guid                windows.GUID
	balloon             uintptr
}

func messages(stop uintptr) {
	var m message
	get := user.NewProc("GetMessageW")
	dispatch := user.NewProc("DispatchMessageW")
	translate := user.NewProc("TranslateMessage")
	for {
		r, _, _ := get.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 || uintptr(m.number) == stop {
			return
		}
		translate.Call(uintptr(unsafe.Pointer(&m)))
		dispatch.Call(uintptr(unsafe.Pointer(&m)))
	}
}

// Keep a noninteractive status window responsive during zip verification/extraction.
func progress(status string) (func(), error) {
	ready := make(chan uintptr, 1)
	done := make(chan bool, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		w, _, _ := user.NewProc("GetSystemMetrics").Call(0)
		h, _, _ := user.NewProc("GetSystemMetrics").Call(1)
		hwnd, _, _ := create.Call(0, uintptr(unsafe.Pointer(text("STATIC"))), uintptr(unsafe.Pointer(text(title+"\r\n"+status))),
			0x10000000|0x00c00000|1|0x200, (w-420)/2, (h-125)/2, 420, 125, 0, 0, 0, 0)
		ready <- hwnd
		if hwnd != 0 {
			messages(finished)
			destroy.Call(hwnd)
		}
	}()
	hwnd := <-ready
	if hwnd == 0 {
		return nil, errors.New("无法创建安装进度窗口。")
	}
	return func() { post.Call(hwnd, finished, 0, 0); <-done }, nil
}

func popup(hwnd uintptr) {
	menu, _, _ := user.NewProc("CreatePopupMenu").Call()
	if menu == 0 {
		return
	}
	defer user.NewProc("DestroyMenu").Call(menu)
	for i, name := range []string{"打开小象工作台", "查看配对码", "打开工作文件夹", "登录 Windows 时启动", "退出小象电脑助手"} {
		var style uintptr
		if i == 3 && exists(login) {
			style = 8
		}
		user.NewProc("AppendMenuW").Call(menu, style, uintptr(i+1), uintptr(unsafe.Pointer(text(name))))
	}
	var p point
	user.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&p)))
	user.NewProc("SetForegroundWindow").Call(hwnd)
	id, _, _ := user.NewProc("TrackPopupMenu").Call(menu, 0x100|2, uintptr(p.x), uintptr(p.y), 0, hwnd, 0)
	post.Call(hwnd, 0, 0, 0)
	var err error
	switch id {
	case 1:
		err = windows.ShellExecute(0, text("open"), text(server), nil, nil, 1)
	case 2:
		err = signal("show-code")
	case 3:
		err = windows.ShellExecute(0, text("open"), text(work), nil, nil, 1)
	case 4:
		err = setLogin(!exists(login))
	case 5:
		if exists(filepath.Join(state, "progress.json")) && dialog("退出会中止当前电脑任务。确定继续吗？", windows.MB_ICONWARNING|windows.MB_YESNO|windows.MB_DEFBUTTON2) != 6 {
			return
		}
		err = signal("stop-agent")
	}
	if err != nil {
		dialog("操作没有完成，请检查当前账号权限。", windows.MB_ICONERROR)
	}
}

func serve(action string) error {
	if !markerOK() {
		return corrupt
	}
	mutex, err := windows.CreateMutex(nil, false, text("Local\\XiaoxiangAssistant.SelfService"))
	if mutex != 0 {
		defer windows.CloseHandle(mutex)
	}
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		if action == "--login" {
			return nil
		}
		return signal("show-code")
	}
	if err != nil {
		return err
	}
	var nid iconData
	recreated, _, _ := user.NewProc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(text("TaskbarCreated"))))
	defaultProc := user.NewProc("DefWindowProcW")
	fn := windows.NewCallback(func(hwnd, msg, w, l uintptr) uintptr {
		switch msg {
		case wake:
			if l == 0x205 || l == 0x202 {
				popup(hwnd)
			}
			return 0
		case recreated:
			notify.Call(0, uintptr(unsafe.Pointer(&nid)))
			return 0
		}
		ret, _, _ := defaultProc.Call(hwnd, msg, w, l)
		return ret
	})
	instance, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetModuleHandleW").Call(0)
	wc := windowClass{fn: fn, instance: instance, class: text("MiwujXiaoxiangAssistant")}
	atom, _, regerr := user.NewProc("RegisterClassW").Call(uintptr(unsafe.Pointer(&wc)))
	if atom == 0 {
		return regerr
	}
	hwnd, _, e := create.Call(0, atom, uintptr(unsafe.Pointer(text(title))), 0, 0, 0, 0, 0, 0, 0, instance, 0)
	if hwnd == 0 {
		return e
	}
	defer destroy.Call(hwnd)
	nid = iconData{size: uint32(unsafe.Sizeof(nid)), hwnd: hwnd, id: 1, flags: 7, callback: wake}
	copy(nid.tip[:], windows.StringToUTF16(title+" · 点击查看配对码或退出"))
	shell.NewProc("ExtractIconExW").Call(uintptr(unsafe.Pointer(text(manager))), 0, 0, uintptr(unsafe.Pointer(&nid.icon)), 1)
	if nid.icon == 0 {
		nid.icon, _, _ = user.NewProc("LoadIconW").Call(0, 32512)
	}
	ok, _, _ := notify.Call(0, uintptr(unsafe.Pointer(&nid)))
	if ok == 0 {
		return errors.New("无法显示任务栏图标，请从开始菜单重新启动助手。")
	}
	defer notify.Call(2, uintptr(unsafe.Pointer(&nid)))
	if action != "--login" {
		if err := signal("show-code"); err != nil {
			return err
		}
	}
	cmd := nodeCommand()
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() {
		_ = cmd.Wait()
		post.Call(hwnd, finished, 0, 0)
	}()
	messages(finished)
	return nil
}
