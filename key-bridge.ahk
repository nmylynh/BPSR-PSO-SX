; key-bridge.ahk (AutoHotkey v2) — logs every call
; Usage examples:
;   AutoHotkey64.exe key-bridge.ahk down W pid:10320
;   AutoHotkey64.exe key-bridge.ahk tap  A exe:BPSR_EPIC.exe
;   AutoHotkey64.exe key-bridge.ahk tap  W focus:pid:10320
; Actions: down | up | tap

#NoTrayIcon
#SingleInstance Force
SetWorkingDir A_ScriptDir
SetKeyDelay 15, 15

logFile := A_ScriptDir "\key-bridge.log"

log(msg) {
    global logFile
    try {
        ts := FormatTime(, "yyyy-MM-dd HH:mm:ss")
        FileAppend ts "  " msg "`n", logFile, "UTF-8"
    } catch e {
        ; last-ditch: show a message box if we can't write at all
        ; (this won't block when launched detached, just in case)
        ; MsgBox "Log write failed: " e.Message
    }
}

; --- parse args ---
if (A_Args.Length < 2) {
    MsgBox "Usage: key-bridge.ahk <down|up|tap> <W|A|S|D> [selector]"
    ExitApp
}
action := A_Args[1]
key    := A_Args[2]
selRaw := A_Args.Length >= 3 ? A_Args[3] : ""

log("START action=" action " key=" key " selRaw=" selRaw)

; --- resolve selector; support optional "focus:" prefix ---
focusFirst := false
selector := selRaw
if (selector != "" && SubStr(selector, 1, 6) = "focus:") {
    focusFirst := true
    selector := SubStr(selector, 7)
}

winSpec := ""
if (selector != "") {
    pos := InStr(selector, ":")
    if (pos > 0) {
        typ := SubStr(selector, 1, pos - 1)
        val := SubStr(selector, pos + 1)
        if (typ = "pid")       winSpec := "ahk_pid " val
        else if (typ = "hwnd") winSpec := "ahk_id "  val
        else if (typ = "exe")  winSpec := "ahk_exe " val
        else if (typ = "title")winSpec := val
        else                   winSpec := selector
    } else {
        winSpec := selector
    }
}

; --- find window ---
hwnd := 0
if (winSpec != "") {
    hwnd := WinExist(winSpec)
    log("LOOKUP winSpec='" winSpec "' hwnd=" (hwnd ? Format("0x{:X}", hwnd) : "0"))
} else {
    log("LOOKUP winSpec=<empty>")
}

; optional activation (focus:)
if (focusFirst && hwnd) {
    try {
        WinActivate "ahk_id " hwnd
        log("FOCUS WinActivate ok")
        Sleep 80
    } catch e {
        log("FOCUS WinActivate failed: " e.Message)
    }
}

; --- send helpers ---
sendOnce(act, k) {
    ControlSend "{" k " down}", , winSpec
    Sleep 15
    if (act = "tap") {
        Sleep 60
        ControlSend "{" k " up}", , winSpec
    } else if (act = "up") {
        ControlSend "{" k " up}", , winSpec
    }
}

sendWindowsMessage(act, k, hwnd) {
    WM_KEYDOWN := 0x100
    WM_KEYUP   := 0x101
    VK := Map("W",0x57,"A",0x41,"S",0x53,"D",0x44)
    if (!VK.Has(k))
        return false
    try {
        if (act = "down") {
            PostMessage WM_KEYDOWN, VK[k], 1, , hwnd
        } else if (act = "up") {
            PostMessage WM_KEYUP, VK[k], 1, , hwnd
        } else if (act = "tap") {
            PostMessage WM_KEYDOWN, VK[k], 1, , hwnd
            Sleep 60
            PostMessage WM_KEYUP, VK[k], 1, , hwnd
        }
        return true
    } catch e {
        return false
    }
}

; --- do it ---
if (hwnd) {
    log("SEND ControlSend action=" action " key=" key)
    sendOnce(action, key)
    ; fallback
    ok := sendWindowsMessage(action, key, hwnd)
    log("SEND PostMessage fallback=" (ok ? "true" : "false"))
} else {
    ; no selector — try blind ControlSend (may still work on focused window)
    log("SEND ControlSend (no hwnd) action=" action " key=" key)
    sendOnce(action, key)
}

log("DONE")
ExitApp
