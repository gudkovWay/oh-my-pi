use std::env;
use std::ffi::CString;
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

const TAG_HELLO: u8 = 0x01;
const TAG_ACCEPT: u8 = 0x02;
const TAG_REJECT: u8 = 0x03;
const TAG_INPUT: u8 = 0x04;
const TAG_OUTPUT: u8 = 0x05;
const TAG_RESIZE: u8 = 0x06;
const TAG_RAW_MODE: u8 = 0x07;
const TAG_ACK: u8 = 0x08;
const TAG_SIGNAL: u8 = 0x09;
const TAG_CLOSE: u8 = 0x0A;

const MAX_FRAME_LEN: usize = 4 * 1024 * 1024;
const PROTOCOL_VERSION: u32 = 1;

static SIG_PIPE_WR: AtomicI32 = AtomicI32::new(-1);

extern "C" fn signal_handler(sig: libc::c_int) {
    let fd = SIG_PIPE_WR.load(Ordering::Relaxed);
    if fd >= 0 {
        let b = [sig as u8];
        unsafe {
            let _ = libc::write(fd, b.as_ptr().cast(), 1);
        }
    }
}

struct TermiosGuard {
    fd: RawFd,
    orig: libc::termios,
    raw: bool,
}

impl TermiosGuard {
    fn new(fd: RawFd) -> io::Result<Self> {
        let mut orig = MaybeUninit::<libc::termios>::uninit();
        let rc = unsafe { libc::tcgetattr(fd, orig.as_mut_ptr()) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            fd,
            orig: unsafe { orig.assume_init() },
            raw: false,
        })
    }

    fn set_raw(&mut self, enable: bool) {
        if self.raw == enable {
            return;
        }
        if enable {
            let mut raw = self.orig;
            unsafe {
                libc::cfmakeraw(&mut raw);
                let _ = libc::tcsetattr(self.fd, libc::TCSANOW, &raw);
            }
            self.raw = true;
        } else {
            unsafe {
                let _ = libc::tcsetattr(self.fd, libc::TCSANOW, &self.orig);
            }
            self.raw = false;
        }
    }
}

impl Drop for TermiosGuard {
    fn drop(&mut self) {
        if self.raw {
            unsafe {
                let _ = libc::tcsetattr(self.fd, libc::TCSANOW, &self.orig);
            }
            self.raw = false;
        }
    }
}

fn get_winsize(fd: RawFd) -> (u16, u16) {
    let mut ws = libc::winsize {
        ws_row: 24,
        ws_col: 80,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let rc = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) };
    if rc == 0 && ws.ws_col > 0 && ws.ws_row > 0 {
        (ws.ws_col, ws.ws_row)
    } else {
        (80, 24)
    }
}

fn set_nonblocking(fd: RawFd, nonblock: bool) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags >= 0 {
            let next = if nonblock {
                flags | libc::O_NONBLOCK
            } else {
                flags & !libc::O_NONBLOCK
            };
            let _ = libc::fcntl(fd, libc::F_SETFL, next);
        }
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn write_all_blocking(fd: RawFd, mut buf: &[u8]) -> io::Result<()> {
    while !buf.is_empty() {
        let n = unsafe { libc::write(fd, buf.as_ptr().cast(), buf.len()) };
        if n > 0 {
            buf = &buf[n as usize..];
        } else if n == 0 {
            return Err(io::Error::new(io::ErrorKind::WriteZero, "write returned 0"));
        } else {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            if err.kind() == io::ErrorKind::WouldBlock {
                let mut pfd = libc::pollfd {
                    fd,
                    events: libc::POLLOUT,
                    revents: 0,
                };
                unsafe {
                    libc::poll(&mut pfd, 1, 5000);
                }
                continue;
            }
            return Err(err);
        }
    }
    Ok(())
}

fn send_frame(fd: RawFd, tag: u8, payload: &[u8]) -> io::Result<()> {
    let mut hdr = [0u8; 5];
    hdr[0] = tag;
    hdr[1..5].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    write_all_blocking(fd, &hdr)?;
    if !payload.is_empty() {
        write_all_blocking(fd, payload)?;
    }
    Ok(())
}

fn read_exact_blocking(stream: &mut UnixStream, buf: &mut [u8]) -> io::Result<()> {
    let mut off = 0;
    while off < buf.len() {
        match stream.read(&mut buf[off..]) {
            Ok(0) => return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "eof")),
            Ok(n) => off += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn recv_frame_blocking(stream: &mut UnixStream) -> io::Result<(u8, Vec<u8>)> {
    let mut hdr = [0u8; 5];
    read_exact_blocking(stream, &mut hdr)?;
    let tag = hdr[0];
    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if len > MAX_FRAME_LEN {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        read_exact_blocking(stream, &mut payload)?;
    }
    Ok((tag, payload))
}

fn should_fallback_immediately(args: &[String]) -> bool {
    if env::var_os("OMP_HOST_ISOLATED").as_deref() == Some(std::ffi::OsStr::new("1")) {
        return true;
    }
    let stdin_tty = unsafe { libc::isatty(libc::STDIN_FILENO) == 1 };
    let stdout_tty = unsafe { libc::isatty(libc::STDOUT_FILENO) == 1 };
    if !stdin_tty || !stdout_tty {
        return true;
    }
    // Any subcommand (e.g. __omp_worker_daemon, update, login, config, host-serve, mcp, stats, join)
    // or positional prompt does not start with '-' -> immediately exec standalone runtime.
    if let Some(first) = args.first() {
        if !first.starts_with('-') {
            return true;
        }
    }
    for a in args {
        match a.as_str() {
            "-p" | "--print" | "--rpc" | "--acp" | "-h" | "--help" | "-v" | "--version" | "--mode" | "--eval"
            | "--export" | "--profile" | "--no-tools" | "--tools" | "--goal" | "--fork" | "--extension" | "-e"
            | "--from-claude" | "--from-codex" | "--from-agy" | "--list-models" | "--list-sessions" => {
                return true;
            }
            _ => {}
        }
    }
    false
}

fn is_same_exe(candidate: &Path, exe: &Path) -> bool {
    if candidate == exe {
        return true;
    }
    match (std::fs::canonicalize(candidate), std::fs::canonicalize(exe)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn resolve_omp_bin() -> PathBuf {
    if let Ok(p) = env::var("OMP_HOST_BIN") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    // Prefer sibling `omp-runtime` next to `omp-client` (used when `omp` itself points to `omp-client`),
    // then sibling `omp` when not identical to current_exe.
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in ["omp-runtime", "omp"] {
                let sibling = dir.join(name);
                if sibling.is_file() && !is_same_exe(&sibling, &exe) {
                    return sibling;
                }
            }
        }
    }
    PathBuf::from("omp-runtime")
}

fn runtime_socket_tag(omp_bin: &Path) -> String {
    use std::os::unix::fs::MetadataExt;
    let canon = std::fs::canonicalize(omp_bin).unwrap_or_else(|_| omp_bin.to_path_buf());
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in canon.as_os_str().as_encoded_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    if let Ok(meta) = std::fs::metadata(&canon) {
        for v in [meta.ino(), meta.size(), meta.mtime() as u64] {
            for b in v.to_le_bytes() {
                hash ^= b as u64;
                hash = hash.wrapping_mul(0x100000001b3);
            }
        }
    }
    format!("{:012x}", hash & 0xffff_ffff_ffff)
}

fn default_socket_path(omp_bin: &Path) -> PathBuf {
    if let Ok(p) = env::var("OMP_HOST_SOCKET") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let runtime = env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("/tmp/omp-runtime-{}", unsafe { libc::geteuid() }));
    let tag = runtime_socket_tag(omp_bin);
    PathBuf::from(runtime).join(format!("omp-host-{}.sock", tag))
}

fn exec_fallback(omp_bin: &Path, args: &[String]) -> ! {
    if let Ok(exe) = env::current_exe() {
        if is_same_exe(omp_bin, &exe) {
            eprintln!(
                "omp-client: refusing recursive exec of {:?}; set OMP_HOST_BIN or place omp-runtime beside omp-client",
                omp_bin
            );
            std::process::exit(127);
        }
    }
    let mut cmd = Command::new(omp_bin);
    cmd.args(args).env("OMP_HOST_ISOLATED", "1");
    let err = cmd.exec();
    eprintln!("omp-client: failed to exec fallback {:?}: {}", omp_bin, err);
    std::process::exit(127);
}

fn connect_with_transient_retry(sock_path: &Path) -> io::Result<UnixStream> {
    for _ in 0..30 {
        match UnixStream::connect(sock_path) {
            Ok(s) => return Ok(s),
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    || e.kind() == io::ErrorKind::Interrupted =>
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(e),
        }
    }
    UnixStream::connect(sock_path)
}

fn connect_or_spawn_host(sock_path: &Path, omp_bin: &Path) -> io::Result<UnixStream> {
    match connect_with_transient_retry(sock_path) {
        Ok(s) => return Ok(s),
        Err(e)
            if e.kind() != io::ErrorKind::NotFound
                && e.kind() != io::ErrorKind::ConnectionRefused =>
        {
            return Err(e);
        }
        Err(_) => {}
    }
    if let Some(parent) = sock_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // Acquire non-blocking advisory lock so concurrent clients spawn only one host.
    let lock_path = sock_path.with_extension("lock");
    let lock_c = CString::new(lock_path.to_string_lossy().as_bytes()).ok();
    let lock_fd = lock_c.as_ref().map(|c| unsafe {
        libc::open(c.as_ptr(), libc::O_CREAT | libc::O_RDWR | libc::O_CLOEXEC, 0o600)
    });
    let got_lock = lock_fd
        .map(|fd| fd >= 0 && unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) == 0 })
        .unwrap_or(false);

    if got_lock {
        // Re-check socket after acquiring lock; ONLY unlink on ConnectionRefused (stale dead socket).
        match connect_with_transient_retry(sock_path) {
            Ok(s) => {
                if let Some(fd) = lock_fd {
                    unsafe { libc::close(fd) };
                }
                return Ok(s);
            }
            Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
                let _ = std::fs::remove_file(sock_path);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => {
                // Socket may be transiently busy; do not unlink or spawn a second host.
            }
        }
        if !sock_path.exists() {
            let mut child = Command::new(omp_bin);
            child
                .arg("host-serve")
                .arg("--socket")
                .arg(sock_path)
                .arg("--idle-exit-ms")
                .arg("30000")
                .env("OMP_HOST_ISOLATED", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            unsafe {
                child.pre_exec(|| {
                    libc::setsid();
                    Ok(())
                });
            }
            let _ = child.spawn();
        }
    }

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if let Ok(s) = connect_with_transient_retry(sock_path) {
            if let Some(fd) = lock_fd {
                if fd >= 0 {
                    unsafe { libc::close(fd) };
                }
            }
            return Ok(s);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    if let Some(fd) = lock_fd {
        if fd >= 0 {
            unsafe { libc::close(fd) };
        }
    }
    Err(io::Error::new(io::ErrorKind::TimedOut, "host startup timed out"))
}

fn build_hello_json(cwd: &str, cols: u16, rows: u16, args: &[String]) -> String {
    let mut s = String::with_capacity(512);
    s.push('{');
    s.push_str(&format!("\"v\":{},", PROTOCOL_VERSION));
    s.push_str(&format!("\"cwd\":{},", json_escape(cwd)));
    s.push_str(&format!("\"cols\":{},\"rows\":{},", cols, rows));
    s.push_str("\"args\":[");
    for (i, a) in args.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_escape(a));
    }
    s.push_str("],\"env\":{");
    let keys = [
        "TERM",
        "TERM_PROGRAM",
        "TERM_PROGRAM_VERSION",
        "COLORTERM",
        "TERN_PANE",
        "TERN_WINDOW_KEY",
        "TERN_TSP",
        "PI_TUI_NATIVE",
        "KITTY_WINDOW_ID",
        "TMUX",
        "LANG",
        "LC_ALL",
        "NO_COLOR",
        "FORCE_COLOR",
    ];
    let mut first = true;
    for k in keys {
        if let Ok(v) = env::var(k) {
            if !first {
                s.push(',');
            }
            first = false;
            s.push_str(&json_escape(k));
            s.push(':');
            s.push_str(&json_escape(&v));
        }
    }
    s.push_str("}}");
    s
}

fn install_signal_pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    set_nonblocking(fds[0], true);
    set_nonblocking(fds[1], true);
    SIG_PIPE_WR.store(fds[1], Ordering::Relaxed);
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = signal_handler as *const () as usize;
        sa.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut sa.sa_mask);
        for sig in [libc::SIGWINCH, libc::SIGTERM, libc::SIGHUP, libc::SIGCONT] {
            libc::sigaction(sig, &sa, std::ptr::null_mut());
        }
    }
    Ok((fds[0], fds[1]))
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let omp_bin = resolve_omp_bin();

    if should_fallback_immediately(&args) {
        exec_fallback(&omp_bin, &args);
    }

    let sock_path = default_socket_path(&omp_bin);
    let mut stream = match connect_or_spawn_host(&sock_path, &omp_bin) {
        Ok(s) => s,
        Err(_) => exec_fallback(&omp_bin, &args),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));

    let cwd = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/".to_string());
    let (cols, rows) = get_winsize(libc::STDOUT_FILENO);
    let hello = build_hello_json(&cwd, cols, rows, &args);

    if send_frame(stream.as_raw_fd(), TAG_HELLO, hello.as_bytes()).is_err() {
        exec_fallback(&omp_bin, &args);
    }

    match recv_frame_blocking(&mut stream) {
        Ok((TAG_ACCEPT, _)) => {}
        Ok((TAG_REJECT, _)) | Err(_) => {
            drop(stream);
            exec_fallback(&omp_bin, &args);
        }
        _ => {
            drop(stream);
            exec_fallback(&omp_bin, &args);
        }
    }

    let _ = stream.set_read_timeout(None);
    // Past TAG_ACCEPT: never exec_fallback() (would launch a duplicate session).
    let mut termios = match TermiosGuard::new(libc::STDIN_FILENO) {
        Ok(g) => g,
        Err(err) => {
            eprintln!("omp-client: failed to read stdin termios after ACCEPT: {}", err);
            drop(stream);
            std::process::exit(1);
        }
    };
    let (sig_rd, sig_wr) = match install_signal_pipe() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("omp-client: failed to install signal pipe after ACCEPT: {}", err);
            drop(termios);
            drop(stream);
            std::process::exit(1);
        }
    };

    let sock_fd = stream.as_raw_fd();
    let orig_stdin_flags = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFL) };
    set_nonblocking(sock_fd, true);
    set_nonblocking(libc::STDIN_FILENO, true);

    let mut sock_buf: Vec<u8> = Vec::with_capacity(65536);
    let mut sock_off: usize = 0;
    let mut tmp = [0u8; 32768];
    let mut exit_code: i32 = 1;
    let mut got_close = false;
    let mut running = true;

    while running {
        let mut pfds = [
            libc::pollfd {
                fd: libc::STDIN_FILENO,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: sock_fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: sig_rd,
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as libc::nfds_t, -1) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }

        // 1. Handle signals (SIGWINCH, SIGTERM, SIGHUP, SIGCONT)
        if (pfds[2].revents & libc::POLLIN) != 0 {
            let mut sbuf = [0u8; 32];
            loop {
                let n = unsafe { libc::read(sig_rd, sbuf.as_mut_ptr().cast(), sbuf.len()) };
                if n <= 0 {
                    break;
                }
                for &sig in &sbuf[..n as usize] {
                    match sig as libc::c_int {
                        libc::SIGWINCH | libc::SIGCONT => {
                            let (c, r) = get_winsize(libc::STDOUT_FILENO);
                            let mut pl = [0u8; 4];
                            pl[0..2].copy_from_slice(&c.to_be_bytes());
                            pl[2..4].copy_from_slice(&r.to_be_bytes());
                            let _ = send_frame(sock_fd, TAG_RESIZE, &pl);
                        }
                        libc::SIGTERM | libc::SIGHUP => {
                            let _ = send_frame(sock_fd, TAG_SIGNAL, &[sig]);
                            exit_code = 128 + (sig as i32);
                            got_close = true;
                            running = false;
                        }
                        _ => {}
                    }
                }
            }
        }

        // 2. Forward PTY stdin -> host INPUT
        if (pfds[0].revents & (libc::POLLIN | libc::POLLHUP)) != 0 {
            loop {
                let n = unsafe { libc::read(libc::STDIN_FILENO, tmp.as_mut_ptr().cast(), tmp.len()) };
                if n > 0 {
                    if send_frame(sock_fd, TAG_INPUT, &tmp[..n as usize]).is_err() {
                        running = false;
                        break;
                    }
                } else if n == 0 {
                    let _ = send_frame(sock_fd, TAG_SIGNAL, &[libc::SIGHUP as u8]);
                    running = false;
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::WouldBlock || err.kind() == io::ErrorKind::Interrupted {
                        break;
                    }
                    running = false;
                    break;
                }
            }
        }

        // 3. Receive host frames -> PTY stdout / RAW_MODE / CLOSE
        if (pfds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            loop {
                let n = unsafe { libc::read(sock_fd, tmp.as_mut_ptr().cast(), tmp.len()) };
                if n > 0 {
                    sock_buf.extend_from_slice(&tmp[..n as usize]);
                } else if n == 0 {
                    running = false;
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::WouldBlock {
                        break;
                    }
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    running = false;
                    break;
                }
            }

            let mut ack_bytes: u32 = 0;
            while sock_buf.len() - sock_off >= 5 {
                let tag = sock_buf[sock_off];
                let len = u32::from_be_bytes([
                    sock_buf[sock_off + 1],
                    sock_buf[sock_off + 2],
                    sock_buf[sock_off + 3],
                    sock_buf[sock_off + 4],
                ]) as usize;
                if len > MAX_FRAME_LEN {
                    running = false;
                    break;
                }
                if sock_buf.len() - sock_off < 5 + len {
                    break;
                }
                let start = sock_off + 5;
                let end = start + len;
                match tag {
                    TAG_OUTPUT => {
                        if write_all_blocking(libc::STDOUT_FILENO, &sock_buf[start..end]).is_err() {
                            running = false;
                            break;
                        }
                        ack_bytes = ack_bytes.saturating_add(len as u32);
                    }
                    TAG_RAW_MODE => {
                        if len >= 1 {
                            termios.set_raw(sock_buf[start] != 0);
                        }
                    }
                    TAG_CLOSE => {
                        if len >= 4 {
                            exit_code = i32::from_be_bytes([
                                sock_buf[start],
                                sock_buf[start + 1],
                                sock_buf[start + 2],
                                sock_buf[start + 3],
                            ]);
                        } else {
                            exit_code = 0;
                        }
                        got_close = true;
                        running = false;
                        break;
                    }
                    _ => {}
                }
                sock_off = end;
            }
            if ack_bytes > 0 && running {
                let _ = send_frame(sock_fd, TAG_ACK, &ack_bytes.to_be_bytes());
            }
            if sock_off > 0 {
                if sock_off == sock_buf.len() {
                    sock_buf.clear();
                    sock_off = 0;
                } else if sock_off >= 65536 {
                    sock_buf.drain(..sock_off);
                    sock_off = 0;
                }
            }
        }
    }

    drop(termios);
    if orig_stdin_flags >= 0 {
        unsafe {
            let _ = libc::fcntl(libc::STDIN_FILENO, libc::F_SETFL, orig_stdin_flags);
        }
    }
    let _ = io::stdout().flush();
    unsafe {
        libc::close(sig_rd);
        libc::close(sig_wr);
    }
    if !got_close && exit_code == 0 {
        exit_code = 1;
    }
    std::process::exit(exit_code);
}
