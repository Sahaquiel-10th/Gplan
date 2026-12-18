package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const title = "小象电脑助手"
const server = "https://ai.miwuj.cn"
const removeKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XiaoxiangComputerAssistant"

var version, payloadSize, payloadHash string
var root, work, active, state, manager, shortcut, login string

func text(s string) *uint16 { return windows.StringToUTF16Ptr(s) }
func dialog(s string, mode uint32) int32 {
	result, _ := windows.MessageBox(0, text(s), text(title+"  "+version), mode|windows.MB_SETFOREGROUND)
	return result
}
func exists(path string) bool { _, err := os.Lstat(path); return err == nil }
func normalDirectory(path string) bool {
	attrs, err := windows.GetFileAttributes(text(path))
	return err == nil && attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0 && attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0
}
func paths() error {
	local, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return err
	}
	profile, err := windows.KnownFolderPath(windows.FOLDERID_Profile, 0)
	if err != nil {
		return err
	}
	programs, err := windows.KnownFolderPath(windows.FOLDERID_Programs, 0)
	if err != nil {
		return err
	}
	startup, err := windows.KnownFolderPath(windows.FOLDERID_Startup, 0)
	if err != nil {
		return err
	}
	base := filepath.Join(local, "XiaoxiangAssistant")
	root = filepath.Join(base, "SelfService")
	state = filepath.Join(root, "device")
	active = filepath.Join(root, "app")
	work = filepath.Join(profile, "Xiaoxiang-Work")
	manager = filepath.Join(active, managerName)
	shortcut = filepath.Join(programs, title+".lnk")
	login = filepath.Join(startup, title+".lnk")
	for _, p := range []string{base, root, state, active, work} {
		if exists(p) && !normalDirectory(p) {
			return errors.New("安装位置或工作文件夹含有链接或异常目录，请联系管理员。")
		}
	}
	return nil
}
func start(exe string, args ...string) error {
	cmd := exec.Command(exe, args...)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func main() {
	runtime.LockOSThread()
	windows.SetDefaultDllDirectories(windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
	if err := run(); err != nil {
		dialog(err.Error(), windows.MB_ICONERROR)
		os.Exit(1)
	}
}
func run() error {
	if windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("请使用自己的普通 Windows 账号启动，无需管理员权限。")
	}
	if err := paths(); err != nil {
		return err
	}
	if err := ole.CoInitialize(0); err != nil {
		return err
	}
	defer ole.CoUninitialize()
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if payloadSize != "" {
		if len(os.Args) != 1 {
			return errors.New("请直接打开安装程序。")
		}
		return install(exe)
	}
	action := ""
	if len(os.Args) == 2 {
		action = os.Args[1]
	}
	if action == "--confirm-removal" {
		return uninstall()
	}
	if !strings.EqualFold(exe, manager) {
		return errors.New("请从开始菜单打开已安装的小象电脑助手。")
	}
	switch action {
	case "--remove":
		// Run a small, identical copy from the user's temporary directory so
		// Windows can remove the installed executable after explicit consent.
		tmp, err := os.MkdirTemp("", "Xiaoxiang-Uninstall-")
		if err != nil {
			return err
		}
		data, err := os.ReadFile(exe)
		if err != nil {
			return err
		}
		file := filepath.Join(tmp, managerName)
		if err = os.WriteFile(file, data, 0600); err != nil {
			return err
		}
		return start(file, "--confirm-removal")
	case "", "--login", "--open":
		return serve(action)
	}
	return errors.New("无法识别的启动选项。")
}

func makeLink(path, arg string) error {
	o, err := oleutil.CreateObject("WScript.Shell")
	if err != nil {
		return err
	}
	defer o.Release()
	shell, err := o.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return err
	}
	defer shell.Release()
	v, err := oleutil.CallMethod(shell, "CreateShortcut", path)
	if err != nil {
		return err
	}
	defer v.Clear()
	link := v.ToIDispatch()
	for key, value := range map[string]string{"TargetPath": manager, "Arguments": arg, "WorkingDirectory": active, "Description": title} {
		if _, err := oleutil.PutProperty(link, key, value); err != nil {
			return err
		}
	}
	_, err = oleutil.CallMethod(link, "Save")
	return err
}
func unlink(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
func setLogin(enabled bool) error {
	if !enabled {
		return unlink(login)
	}
	return makeLink(login, "--login")
}
func register(enabled bool) error {
	if err := makeLink(shortcut, ""); err != nil {
		return err
	}
	if err := setLogin(enabled); err != nil {
		return err
	}
	key, _, err := registry.CreateKey(registry.CURRENT_USER, removeKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	values := map[string]string{"DisplayName": title, "DisplayVersion": version, "DisplayIcon": manager, "InstallLocation": active, "URLInfoAbout": server, "UninstallString": "\"" + manager + "\" --remove"}
	for k, v := range values {
		if err := key.SetStringValue(k, v); err != nil {
			return err
		}
	}
	if err := key.SetDWordValue("NoModify", 1); err != nil {
		return err
	}
	return key.SetDWordValue("NoRepair", 1)
}

func signal(file string) error {
	f, err := os.OpenFile(filepath.Join(state, file), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return f.Close()
}

func stopAgent() error {
	if !exists(state) {
		return nil
	}
	if exists(filepath.Join(state, "progress.json")) {
		return errors.New("有任务或回执尚未完成。请在工作台核对并停止任务后再试。")
	}
	if !exists(filepath.Join(state, "agent.pid")) {
		return nil
	}
	if err := signal("stop-agent"); err != nil {
		return err
	}
	limit := time.Now().Add(20 * time.Second)
	for time.Now().Before(limit) {
		if !exists(filepath.Join(state, "agent.pid")) {
			time.Sleep(500 * time.Millisecond)
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("助手尚未退出，请从任务栏退出助手后再试。没有强制结束任务。")
}
func markerOK() bool {
	b, err := os.ReadFile(filepath.Join(active, ".xiaoxiang"))
	return err == nil && string(b) == server
}

func install(exe string) error {
	if windows.RtlGetVersion().BuildNumber < 26100 {
		return errors.New("这台电脑的 Windows 版本较早。请使用支持 MXC 隔离的 Windows 11 电脑，或联系管理员。")
	}
	upgrading := exists(active)
	action := "安装"
	if upgrading {
		if !markerOK() {
			return errors.New("安装位置已有其他文件，未覆盖。")
		}
		action = "更新"
	}
	if exists(filepath.Join(filepath.Dir(root), "device", "device.json")) {
		return errors.New("此账号已由管理员配置电脑助手，请联系管理员更新。")
	}
	message := fmt.Sprintf("为当前用户%s%s？\n\n在网页中逐次确认任务后，助手可读取、修改和删除下列文件夹中的文件。\n%s\n\n请使用副本。必要内容会交给小象工作台和模型服务处理。助手将在任务栏运行，可随时退出。\n\n程序位置  %s\n%s", action, title, work, active, server)
	if dialog(message, windows.MB_OKCANCEL|windows.MB_ICONINFORMATION) != 1 {
		return nil
	}
	option := dialog("登录 Windows 时自动启动小象电脑助手？\n\n选择“否”可从开始菜单手动启动。登录启动不会自动批准任务。", windows.MB_YESNOCANCEL|windows.MB_DEFBUTTON2|windows.MB_ICONQUESTION)
	if option != 6 && option != 7 {
		return nil
	}
	cleanup, err := progress("正在校验和解压，请稍候…")
	if err != nil {
		return err
	}
	defer cleanup()
	f, err := os.Open(exe)
	if err != nil {
		return err
	}
	defer f.Close()
	n, err := strconv.ParseInt(payloadSize, 10, 64)
	if err != nil {
		return corrupt
	}
	z, err := payload(f, n, payloadHash)
	if err != nil {
		return err
	}
	list, size, err := files(z)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(root, 0700); err != nil {
		return err
	}
	var free uint64
	if windows.GetDiskFreeSpaceEx(text(root), &free, nil, nil) == nil && free < size+100*1024*1024 {
		return errors.New("本地磁盘可用空间不足，请预留至少 1 GB 后重试。")
	}
	stage, err := os.MkdirTemp(root, "staging-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	for _, entry := range list {
		if err = unpack(entry, stage); err != nil {
			return err
		}
	}
	if err = os.WriteFile(filepath.Join(stage, ".xiaoxiang"), []byte(server), 0600); err != nil {
		return err
	}
	if err = os.MkdirAll(state, 0700); err != nil {
		return err
	}
	if err = os.MkdirAll(work, 0700); err != nil {
		return err
	}
	settings := map[string]string{"server": server, "folder": work, "stateDir": state, "codex": filepath.Join(active, "runtime", "bin", "codex.exe"), "windowsSandbox": "mxc"}
	raw, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(stage, "config.json"), raw, 0600); err != nil {
		return err
	}
	if err = stopAgent(); err != nil {
		return err
	}
	previous := stage + "-old"
	if upgrading {
		if err = os.Rename(active, previous); err != nil {
			return errors.New("旧版本正在使用，请退出助手后重试。")
		}
	}
	if err = os.Rename(stage, active); err != nil {
		if upgrading {
			_ = os.Rename(previous, active)
		}
		return err
	}
	if err = register(option == 6); err == nil {
		err = start(manager, "--open")
	}
	if err != nil {
		if e := os.Rename(active, stage); e == nil && upgrading {
			_ = os.Rename(previous, active)
		}
		return fmt.Errorf("无法创建开始菜单入口或启动助手，请联系管理员。\n%w", err)
	}
	if upgrading {
		_ = os.RemoveAll(previous)
	}
	return nil
}

func uninstall() error {
	if !markerOK() {
		return errors.New("没有找到可卸载的小象电脑助手。")
	}
	if dialog("卸载小象电脑助手？\n\n将停止助手并删除程序、登录启动项、本机绑定凭证及本地会话。工作文件夹和网页历史会保留，请在网页上解除本机绑定。", windows.MB_YESNO|windows.MB_DEFBUTTON2|windows.MB_ICONWARNING) != 6 {
		return nil
	}
	if err := stopAgent(); err != nil {
		return err
	}
	if err := unlink(login); err != nil {
		return err
	}
	if err := unlink(shortcut); err != nil {
		return err
	}
	if err := os.RemoveAll(active); err != nil {
		return err
	}
	if err := os.RemoveAll(state); err != nil {
		return err
	}
	_ = os.Remove(root)
	err := registry.DeleteKey(registry.CURRENT_USER, removeKey)
	if err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	dialog("小象电脑助手已卸载。工作文件仍保存在\n"+work, windows.MB_ICONINFORMATION)
	return nil
}

func nodeCommand() *exec.Cmd {
	cmd := exec.Command(filepath.Join(active, "runtime", "node.exe"), filepath.Join(active, "agent.mjs"), "--config", filepath.Join(active, "config.json"))
	cmd.Dir = active
	// Console-free Node is represented by the visible, interactive tray icon.
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	for _, v := range os.Environ() {
		k := strings.ToUpper(strings.SplitN(v, "=", 2)[0])
		if strings.HasPrefix(k, "COMPUTER_") || strings.HasPrefix(k, "NODE_") || strings.HasPrefix(k, "CODEX_") || strings.HasPrefix(k, "OPENAI_") {
			continue
		}
		cmd.Env = append(cmd.Env, v)
	}
	return cmd
}
