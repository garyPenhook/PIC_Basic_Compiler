//! The `basil` command line, in the library so that another program can offer it with a C compiler of its own
//! (`cc::Compiler`).

use crate::cc;
use crate::codegen::generate;
use crate::diag::{Diagnostics, Render, Severity};
use crate::toolchain;
use crate::driver::{c_stub, report, run_pic_as, run_xc8_cc, target_of, usage_summary};
use crate::lower::lower;
use crate::project::{LoadConfig, load};
use crate::sema::{SemaConfig, analyze};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const USAGE: &str = "usage: basil [options] <program.bas>\nTry 'basil --help' for more information.";

const HELP: &str = "basil - BASIC compiler for PIC microcontrollers

usage: basil [options] <program.bas>

Compiles <program.bas> to <program>.hex, with <program>.S (assembly) and
<program>.map beside it.

options:
  -o FILE         write the hex file to FILE
  --check         front end only (syntax, types, declarations); no output files
  --explain CODE  explain a diagnostic code (E-TYPE, W-NARROW, ...) with an example
  -S              stop after writing the assembly
  --report        also print words per routine and every RAM object
  -O0             no optimisation (-O1, -O2 and -Os mean the default, optimise)
  -g              debug build: line, variable and routine information in <program>.elf
  --dual          two builds in one run: the optimised release (<program>.hex, .elf, .S, .map)
                  and an unoptimised debug build that keeps every variable
                  (<program>_debug.hex, _debug.elf with all symbols, _debug.S, _debug.map)
  --keep-vars     keep stores to variables nothing reads (for simulator tests)
  -D NAME         define a preprocessor name (repeatable)
  -L DIR          add a library folder (repeatable)
  --devices DIR   folder holding the device descriptions
  --pic-as PATH   the pic-as assembler (default: $BASIL_PICAS, then pic-as on PATH,
                  then the newest MPLAB XC8 install)
  --dfp DIR       the device pack's xc8 folder (default: $BASIL_DFP, then the pack the
                  device file names under ~/.mchp_packs/Microchip or MPLAB X's packs)
  --xc8-cc PATH   the xc8-cc C compiler (default: $BASIL_XC8CC, then the XC8 install of pic-as)
  --cc xc8|cbasil who compiles the CFiles: xc8, or cbasil, compiled into the program (needs the basil built in the
                  C_Compiler repository). Default: cbasil for a PIC18 part in that build, else xc8; --xc8-cc without --cc also means
                  xc8 (BASIL_XC8CC and the settings file only say where XC8 is)
  --packs DIR     an extra folder holding device packs as <pack>/<version>/xc8 (repeatable;
                  also $BASIL_PACKS)
  --doctor        show the tools and packs found, check the packs the parts need, run a test build; exit non-zero if not ready
  -V, --version   print the version and exit
  -h, --help      print this help and exit

The optimiser's trial builds run up to 3 at a time (fewer on a machine with fewer
processors); $BASIL_JOBS=N sets how many.

Tool paths can also be kept in ~/.config/basil/config (%APPDATA%\\basil\\config on Windows)
as `pic-as = PATH`, `xc8-cc = PATH`, `dfp = DIR` and `packs = DIR` lines; flags and
environment variables win over it.

lib/ and devices/ are found in the source file's folder or the nearest parent; the
modules and devices built into basil are used last.
Full documentation: docs/MANUAL.md
";

/// The nearest folder called `name` in `start` or one of its parents. Only the nearest is used,
/// so a stray `lib` or `devices` folder higher up cannot shadow the project's own.
fn nearest_with(start: &Path, name: &str) -> Option<PathBuf> {
    start.ancestors().map(|d| d.join(name)).find(|c| c.is_dir())
}

/// `--doctor`: what basil found on this machine, which of the packs the supported parts need are installed, and a test
/// build. Fails when pic-as is missing, no pack is usable or the test build fails.
fn doctor() -> ExitCode {
    println!("basil {}", env!("CARGO_PKG_VERSION"));
    match toolchain::config_path() {
        Some(p) if p.is_file() => println!("settings: {}", p.display()),
        Some(p) => println!("settings: none (optional file: {})", p.display()),
        None => {}
    }
    let mut pic_as_found = false;
    match toolchain::resolve_pic_as(None) {
        Ok(p) => {
            pic_as_found = true;
            let v = std::process::Command::new(&p).arg("--version").output().ok().map(|o| String::from_utf8_lossy(if o.stdout.is_empty() { &o.stderr } else { &o.stdout }).lines().next().unwrap_or("").trim().to_string()).unwrap_or_default();
            println!("pic-as:  {}{}", p.display(), if v.is_empty() { String::new() } else { format!("  ({v})") });
            match toolchain::resolve_xc8_cc(&p, None) {
                Ok(c) => println!("xc8-cc:  {}", c.display()),
                Err(e) => println!("xc8-cc:  missing (only programs that call C need it)\n         {e}"),
            }
        }
        Err(e) => {
            println!("pic-as:  MISSING\n{e}");
        }
    }
    let roots = toolchain::pack_roots(&[]);
    for r in &roots {
        let n = std::fs::read_dir(r).map(|d| d.filter_map(|e| e.ok()).filter(|e| e.path().is_dir()).count()).unwrap_or(0);
        println!("packs:   {} ({n} found)", r.display());
    }
    let built_in = crate::embedded::dirs();
    match &built_in {
        Some((lib, dev)) => println!("built-in: lib {}, devices {}", lib.display(), dev.display()),
        None => println!("built-in: lib and devices cache not writable; only folders next to the program are used"),
    }
    // The packs the device descriptions name: a folder of packs is no use if it lacks these.
    let needs = built_in.as_ref().map(|(_, dev)| toolchain::packs_needed(dev)).unwrap_or_default();
    let mut usable: Vec<(&toolchain::PackNeed, bool)> = Vec::new();
    let mut missing = Vec::new();
    if !needs.is_empty() {
        println!("device packs the supported parts need:");
    }
    for n in &needs {
        let parts = format!("{} part{}, e.g. {}", n.devices.len(), if n.devices.len() == 1 { "" } else { "s" }, n.devices[0]);
        match toolchain::resolve_dfp(None, &[], &n.pack, &n.version) {
            Ok(d) if d.exact => {
                println!("  ok       {} {} ({parts})", n.pack, n.version);
                usable.push((n, true));
            }
            Ok(d) => {
                println!("  older    {} {} not installed, {} is ({parts}); builds work but the configuration bits can differ", n.pack, n.version, d.version);
                usable.push((n, false));
            }
            Err(_) => {
                println!("  MISSING  {} {} ({parts})", n.pack, n.version);
                missing.push(n);
            }
        }
    }
    if !missing.is_empty() {
        println!("  To install a missing pack: MPLAB X (Tools > Packs), or unpack it to {}/<pack>/<version>,", home_pack_dir());
        println!("  or set BASIL_DFP / pass --dfp DIR (the pack's xc8 folder) or --packs DIR.");
    }
    if built_in.is_some() && needs.is_empty() {
        println!("  (no device descriptions found to check against)");
    }
    // The end-to-end check: build a one-line program for one part of each usable pack.
    let mut selftest_ok = true;
    let mut selftested = 0;
    if pic_as_found {
        for (n, _) in &usable {
            selftested += 1;
            match selftest(&n.devices[0]) {
                Ok(words) => println!("selftest: {} builds ({words} words)", n.devices[0]),
                Err(e) => {
                    selftest_ok = false;
                    println!("selftest: {} FAILED\n{}", n.devices[0], e.lines().map(|l| format!("         {l}")).collect::<Vec<_>>().join("\n"));
                }
            }
        }
    }
    let ready = pic_as_found && selftest_ok && selftested > 0;
    if ready && missing.is_empty() {
        println!("ready: yes, every supported part can be built");
    } else if ready {
        let lost: usize = missing.iter().map(|n| n.devices.len()).sum();
        println!("ready: partly, {lost} supported part(s) need a pack that is not installed (see MISSING above)");
    } else if !pic_as_found {
        println!("ready: no, install MPLAB XC8 first");
    } else if selftested == 0 {
        println!("ready: no, no device pack is installed");
    } else {
        println!("ready: no, the test build failed");
    }
    if ready { ExitCode::SUCCESS } else { ExitCode::from(1) }
}

fn home_pack_dir() -> String {
    toolchain::home_dir().map(|h| h.join(".mchp_packs").join("Microchip").display().to_string()).unwrap_or_else(|| "<home>/.mchp_packs/Microchip".into())
}

/// Build a one-line program for `device` with this same compiler in a scratch folder; the number of words on success,
/// the compiler's messages on failure.
fn selftest(device: &str) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot find myself: {e}"))?;
    let dir = std::env::temp_dir().join(format!("basil-doctor-{}-{device}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot make {}: {e}", dir.display()))?;
    let src = dir.join("doctor.bas");
    let r = std::fs::write(&src, format!("Program Doctor\nDevice = {device}\nClock = 4\nEnd\n")).map_err(|e| format!("cannot write {}: {e}", src.display())).and_then(|_| {
        // current_dir is the scratch folder so a stray lib/ or devices/ folder in the user's directory cannot interfere
        let o = std::process::Command::new(&exe).arg(&src).current_dir(&dir).output().map_err(|e| format!("cannot run {}: {e}", exe.display()))?;
        let text = String::from_utf8_lossy(&o.stderr).to_string();
        if o.status.success() {
            let words = text.lines().find_map(|l| l.split('(').nth(1)?.split(" words").next().map(str::to_string)).unwrap_or_default();
            Ok(words)
        } else {
            Err(text.trim().to_string())
        }
    });
    let _ = std::fs::remove_dir_all(&dir);
    r
}

/// The `basil` command line. `cbasil` is the C compiler this program was built with, if any (see `cc`).
pub fn run(cbasil: Option<cc::Compiler>) -> ExitCode {
    let mut args = std::env::args().skip(1);
    let mut file: Option<PathBuf> = None;
    let mut check_only = false;
    let mut asm_only = false;
    let mut want_report = false;
    let mut optimise = true;
    let mut keep_vars = false;
    let mut debug = false;
    let mut dual = false;
    let mut out_hex: Option<PathBuf> = None;
    let mut pic_as: Option<PathBuf> = None;
    let mut dfp_arg: Option<PathBuf> = None;
    let mut xc8_arg: Option<PathBuf> = None;
    let mut cc: Option<bool> = None;
    let mut pack_dirs: Vec<PathBuf> = Vec::new();
    let mut defines = Vec::new();
    let mut lib_dirs = Vec::new();
    let mut dev_dirs = Vec::new();
    while let Some(a) = args.next() {
        match a.as_str() {
            "--version" | "-V" => {
                println!("basil {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            "--help" | "-h" => {
                print!("{HELP}");
                return ExitCode::SUCCESS;
            }
            "--check" => check_only = true,
            "--explain" => {
                let Some(code) = args.next() else {
                    eprintln!("basil: --explain needs a code, e.g. `basil --explain E-TYPE`");
                    return ExitCode::from(2);
                };
                return explain(&code);
            }
            "-S" => asm_only = true,
            "--report" => want_report = true,
            "-O0" => optimise = false,
            "--keep-vars" => keep_vars = true,
            "-g" => debug = true,
            "--dual" => dual = true,
            "-O1" | "-O2" | "-Os" => optimise = true,
            "-o" => match args.next() {
                Some(v) => out_hex = Some(PathBuf::from(v)),
                None => return usage(),
            },
            "--pic-as" => match args.next() {
                Some(v) => pic_as = Some(PathBuf::from(v)),
                None => return usage(),
            },
            "--dfp" => match args.next() {
                Some(v) => dfp_arg = Some(PathBuf::from(v)),
                None => return usage(),
            },
            "--cc" => match args.next().as_deref() {
                Some("cbasil") => cc = Some(true),
                Some("xc8") => cc = Some(false),
                _ => return usage(),
            },
            "--xc8-cc" => match args.next() {
                Some(v) => xc8_arg = Some(PathBuf::from(v)),
                None => return usage(),
            },
            "--packs" => match args.next() {
                Some(v) => pack_dirs.push(PathBuf::from(v)),
                None => return usage(),
            },
            "--doctor" => return doctor(),
            "-D" => match args.next() {
                Some(v) => defines.push(v),
                None => return usage(),
            },
            "-L" => match args.next() {
                Some(v) => lib_dirs.push(PathBuf::from(v)),
                None => return usage(),
            },
            "--devices" => match args.next() {
                Some(v) => dev_dirs.push(PathBuf::from(v)),
                None => return usage(),
            },
            s if s.starts_with('-') => return usage(),
            s => {
                if file.replace(PathBuf::from(s)).is_some() {
                    return usage();
                }
            }
        }
    }
    let Some(file) = file else { return usage() };
    if dual {
        return build_dual(&file, out_hex.as_deref());
    }

    let start = file.canonicalize().ok().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_else(|| PathBuf::from("."));
    lib_dirs.extend(nearest_with(&start, "lib"));
    dev_dirs.extend(nearest_with(&start, "devices"));
    // Last resort: the modules and device descriptions built into this compiler.
    if let Some((lib, dev)) = crate::embedded::dirs() {
        lib_dirs.push(lib);
        dev_dirs.push(dev);
    }

    let mut diags = Diagnostics::default();
    let mut project = load(&file, &LoadConfig { lib_dirs, defines, devices_dirs: dev_dirs.clone(), optimise }, &mut diags);
    // Run semantic analysis even after syntax errors in other units so that one run reports as
    // much as possible, but not when the main file did not parse at all.
    if project.units.is_empty() {
        for d in &diags.items {
            eprintln!("{}", Render(d, &project.sources));
        }
        eprintln!("basil: {} error(s)", diags.error_count());
        explain_hint(&diags.items);
        return ExitCode::from(1);
    }
    let analysis = analyze(&project, &SemaConfig { devices_dirs: dev_dirs }, &mut diags);
    let dev_name = analysis.device.as_ref().map(|d| d.device.name.clone()).unwrap_or_else(|| "no device".into());
    let front_errors = diags.error_count();

    // Lowering and code generation only run on a program the front end accepted.
    let mut program = None;
    if front_errors == 0 && !check_only {
        program = lower(&project, &analysis, &mut diags);
    }
    // Set when the C files were compiled by cbasil without being asked: a later failure then says how to get XC8 back.
    let mut defaulted = false;
    // The program's C files are compiled into it here, before the optimiser sees it, when `--cc cbasil` asks for it or,
    // with no `--cc`, when that is the default for the part. `--xc8-cc` names a compiler to use, so it is not ignored.
    let asked = cc == Some(true);
    let by_default = cc.is_none() && xc8_arg.is_none() && analysis.device.as_ref().is_some_and(|d| cbasil.is_some() && cc::default_for(d));
    if (asked || by_default) && let (Some(p), Some(dev)) = (program.take(), analysis.device.as_ref()) {
        if cc::has_object_file(&p) {
            if asked {
                eprintln!("basil: --cc cbasil: a CFile is an object or library, which cbasil cannot read; this program is built by the vendor toolchain");
            }
            program = Some(p);
        } else if !p.cfiles.is_empty() || (asked && p.c_link()) {
            if let Some(why) = cc::unsupported(&p, dev) {
                eprintln!("basil: --cc cbasil: {why}");
                return ExitCode::from(1);
            }
            let files: Vec<PathBuf> = p.cfiles.iter().map(|f| start.join(f)).collect();
            if let Some(f) = files.iter().find(|f| !f.is_file()) {
                eprintln!("basil: C file {} not found (CFile names are relative to the program's folder)", f.display());
                return ExitCode::from(1);
            }
            let Some(compile) = cbasil else {
                eprintln!("basil: --cc cbasil: {}", cc::ABSENT);
                return ExitCode::from(1);
            };
            let job = cc::Job { files: &files, device: dev, dfp: dfp_arg.as_deref(), packs: &pack_dirs, include_dir: &start };
            match compile(p, job, &mut project.sources) {
                Ok(q) => {
                    program = Some(q);
                    defaulted = by_default;
                }
                Err(report) => {
                    eprint!("{report}");
                    eprintln!("basil: the C files did not compile");
                    if by_default {
                        default_hint();
                    }
                    return ExitCode::from(1);
                }
            }
        } else {
            program = Some(p);
        }
    }
    // The target is built once: the size trials of the optimiser and the final build see the same options.
    let target = analysis.device.as_ref().map(|dev| {
        let mut target = target_of(dev);
        target.opt = optimise;
        target.keep_vars = keep_vars;
        if debug {
            // Absolute paths, so the debugger finds the sources wherever it is started.
            target.debug_files = project.sources.names().map(|n| std::fs::canonicalize(n).map(|p| p.display().to_string()).unwrap_or_else(|_| n.to_string())).collect();
        }
        target
    });
    // The build of the final program when the size trials already made it.
    let mut built = None;
    if optimise && let Some(p) = &mut program {
        if let Some(t) = &target {
            // Calls that pass constants may get their own copy of the routine; kept only where the program shrinks
            // and still builds (no errors, and the hardware return stack is deep enough).
            built = crate::opt::optimize_sized(p, &|q| {
                let g = generate(q, t);
                if g.errors.is_empty() && g.stack_levels <= t.hw_stack { Some((g.out.words, g)) } else { None }
            });
        } else {
            crate::opt::optimize(p);
        }
    }
    let mut generated = None;
    if let Some(p) = &program {
        let target = target.as_ref().unwrap();
        // A trial build was of this very program with this same target, so it is the build; otherwise build it now.
        let g = built.unwrap_or_else(|| generate(p, target));
        for (span, msg) in &g.errors {
            let code = if msg.starts_with("out of data RAM") {
                "E-RAM"
            } else if msg.starts_with("the program needs") {
                "E-ROM"
            } else {
                "E-BACKEND"
            };
            diags.error(code, *span, msg.clone());
        }
        if g.errors.is_empty() && g.stack_levels > target.hw_stack {
            diags.error("E-STACK", crate::diag::Span::default(), format!("the hardware return stack can need {} levels (calls, helpers and interrupt entries) but the device has {}", g.stack_levels, target.hw_stack));
        }
        generated = Some(g);
    }

    let mut items = diags.items.clone();
    items.sort_by_key(|d| (d.span.file, d.span.line, d.span.col));
    for d in &items {
        eprintln!("{}", Render(d, &project.sources));
    }
    let errors = diags.error_count();
    let warnings = items.iter().filter(|d| d.severity == Severity::Warning).count();
    if errors > 0 {
        eprintln!("basil: {errors} error(s), {warnings} warning(s)");
        explain_hint(&items);
        if defaulted {
            default_hint();
        }
        return ExitCode::from(1);
    }
    if check_only {
        eprintln!("basil: front end OK ({} unit(s), {dev_name}, {warnings} warning(s))", project.units.len());
        return ExitCode::SUCCESS;
    }
    let (program, generated) = (program.unwrap(), generated.unwrap());

    let hex = out_hex.unwrap_or_else(|| file.with_extension("hex"));
    // xc8-cc names the object of the C code after the output file, so the assembly must not share its stem.
    let stem = hex.file_stem().and_then(|s| s.to_str()).unwrap_or("out").to_string();
    let dspic_part = analysis.device.as_ref().is_some_and(|d| d.device.family == "dspic33");
    let asm_path = if !program.c_link() || dspic_part { hex.with_extension("S") } else { hex.with_file_name(format!("{stem}_basil.S")) };
    let map_path = hex.with_extension("map");
    // A build into a folder that does not exist yet (`-o output/x.hex`) makes the folder; a check never does.
    if let Some(parent) = hex.parent().filter(|p| !p.as_os_str().is_empty()) {
        if let Err(e) = std::fs::create_dir_all(parent) {
            eprintln!("basil: cannot make {}: {e}", parent.display());
            return ExitCode::from(1);
        }
    }
    if let Err(e) = std::fs::write(&asm_path, &generated.out.text) {
        eprintln!("basil: cannot write {}: {e}", asm_path.display());
        return ExitCode::from(1);
    }
    // The readable form of the assembly, next to it: BASIC statements, addresses, BASIC variable names.
    let lst_path = hex.with_extension("lst");
    let texts: std::collections::HashMap<String, &str> = project.sources.names().zip(project.sources.texts()).map(|(n, t)| (std::fs::canonicalize(n).map(|p| p.display().to_string()).unwrap_or_else(|_| n.to_string()), t)).collect();
    let dspic = analysis.device.as_ref().is_some_and(|d| d.device.family == "dspic33");
    let lst = if dspic { generated.out.text.clone() } else { crate::listing::listing(&generated.out.text, &|f, n| texts.get(f).and_then(|t| t.lines().nth((n as usize).checked_sub(1)?)).map(str::to_string)) };
    if let Err(e) = std::fs::write(&lst_path, lst) {
        eprintln!("basil: cannot write {}: {e}", lst_path.display());
    }
    if want_report {
        print!("{}", report(analysis.device.as_ref().unwrap(), &program, &generated));
    }
    if asm_only {
        eprintln!("basil: wrote {} ({} words)", asm_path.display(), generated.out.words);
        return ExitCode::SUCCESS;
    }
    if dspic {
        let dev = analysis.device.as_ref().unwrap();
        let gcc = match toolchain::resolve_xc_dsc(None) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("basil: {e}");
                return ExitCode::from(1);
            }
        };
        let dfp = match toolchain::resolve_dspic_dfp(dfp_arg.as_deref(), &pack_dirs, &dev.device.pack, &dev.device.pack_version) {
            Ok(d) => {
                if !d.exact {
                    eprintln!("basil: warning: device pack {} {} is not installed; using {} ({})", dev.device.pack, dev.device.pack_version, d.version, d.dir.display());
                }
                d.dir
            }
            Err(e) => {
                eprintln!("basil: {e}");
                return ExitCode::from(1);
            }
        };
        let cfiles: Vec<PathBuf> = program.cfiles.iter().map(|f| start.join(f)).collect();
        for f in &cfiles {
            if !f.is_file() {
                eprintln!("basil: C file {} not found (CFile names are relative to the program's folder)", f.display());
                return ExitCode::from(1);
            }
        }
        match crate::driver::run_xc_dsc(&gcc, dev, &asm_path, &cfiles, program.c_link(), &dfp, &hex, &map_path) {
            Ok(run) => {
                for line in run.output.lines().filter(|l| !run.ok || l.contains("error") || l.contains("arning")) {
                    eprintln!("xc-dsc: {line}");
                }
                if !run.ok {
                    eprintln!("basil: the assembler or linker failed; see {}", asm_path.display());
                    return ExitCode::from(1);
                }
            }
            Err(e) => {
                eprintln!("basil: {e}");
                return ExitCode::from(1);
            }
        }
        eprintln!("basil: {} -> {} ({} words)", file.display(), hex.display(), generated.out.words);
        let color = std::io::IsTerminal::is_terminal(&std::io::stderr()) && std::env::var_os("NO_COLOR").is_none();
        eprint!("{}", usage_summary(dev, &generated, color));
        return ExitCode::SUCCESS;
    }
    let pic_as = match toolchain::resolve_pic_as(pic_as.as_deref()) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("basil: {e}");
            return ExitCode::from(1);
        }
    };
    let dev = analysis.device.as_ref().unwrap();
    let dfp = match toolchain::resolve_dfp(dfp_arg.as_deref(), &pack_dirs, &dev.device.pack, &dev.device.pack_version) {
        Ok(d) => {
            if !d.exact {
                eprintln!("basil: warning: device pack {} {} is not installed; using {} ({})", dev.device.pack, dev.device.pack_version, d.version, d.dir.display());
            }
            d.dir
        }
        Err(e) => {
            eprintln!("basil: {e}");
            return ExitCode::from(1);
        }
    };
    let linked = if !program.c_link() {
        run_pic_as(&pic_as, dev, &asm_path, &dfp, &hex, &map_path)
    } else {
        let xc8 = match toolchain::resolve_xc8_cc(&pic_as, xc8_arg.as_deref()) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("basil: {e}");
                return ExitCode::from(1);
            }
        };
        let stub = hex.with_file_name(format!("{stem}_cstub.c"));
        if let Err(e) = std::fs::write(&stub, c_stub(&program.externs, &program.exports)) {
            eprintln!("basil: cannot write {}: {e}", stub.display());
            return ExitCode::from(1);
        }
        let cfiles: Vec<PathBuf> = program.cfiles.iter().map(|f| start.join(f)).collect();
        for f in &cfiles {
            if !f.is_file() {
                eprintln!("basil: C file {} not found (CFile names are relative to the program's folder)", f.display());
                return ExitCode::from(1);
            }
        }
        let reserved = crate::codegen::ram_ranges(&generated.objs, &generated.layout);
        run_xc8_cc(&xc8, dev, &asm_path, &stub, &cfiles, &reserved, &dfp, &hex, &map_path)
    };
    match linked {
        Ok(run) => {
            for line in run.output.lines().filter(|l| !run.ok || l.contains("error") || l.contains("warning")) {
                eprintln!("pic-as: {line}");
            }
            if !run.ok {
                eprintln!("basil: the assembler or linker failed; see {}", asm_path.display());
                if defaulted {
                    default_hint();
                }
                return ExitCode::from(1);
            }
        }
        Err(e) => {
            eprintln!("basil: {e}");
            return ExitCode::from(1);
        }
    }
    if debug {
        let elf = hex.with_extension("elf");
        let source = std::fs::canonicalize(&file).unwrap_or_else(|_| file.clone());
        let mut info = generated.debug.clone();
        if program.c_link() {
            // The code is relocatable: addresses so far are offsets from `_basil_entry`.
            let base = std::fs::read_to_string(&map_path).ok().and_then(|m| m.lines().find_map(|l| l.strip_prefix("_basil_entry").and_then(|r| u32::from_str_radix(r.split_whitespace().nth(1)?, 16).ok())));
            match base {
                Some(b) => {
                    for f in &mut info.funcs {
                        f.low += b;
                        f.high += b;
                    }
                    info.end += b;
                }
                None => eprintln!("basil: warning: no _basil_entry in {}; the debug addresses are wrong", map_path.display()),
            }
        }
        let done = std::fs::read(&elf).map_err(|e| e.to_string()).and_then(|mut b| crate::dwarf::augment(&mut b, &info, &source.display().to_string()).and_then(|_| std::fs::write(&elf, b).map_err(|e| e.to_string())));
        if let Err(e) = done {
            eprintln!("basil: warning: no variable information in {}: {e}", elf.display());
        }
    }
    if dev.device.family == "pic16e" {
        eprintln!("basil: {} -> {} ({} words)", file.display(), hex.display(), generated.out.words);
    } else {
        eprintln!("basil: {} -> {} ({} words, {} bytes)", file.display(), hex.display(), generated.out.words, generated.out.words * 2);
    }
    let color = std::io::IsTerminal::is_terminal(&std::io::stderr()) && std::env::var_os("NO_COLOR").is_none();
    eprint!("{}", usage_summary(analysis.device.as_ref().unwrap(), &generated, color));
    ExitCode::SUCCESS
}

/// After a failed build whose C files went to cbasil by default.
fn default_hint() {
    eprintln!("basil: the C files were compiled by cbasil, the default for this part; `--cc xc8` builds them with XC8");
}

/// `basil --explain CODE`.
fn explain(code: &str) -> ExitCode {
    match crate::explain::explain(code) {
        Some(text) => {
            print!("{text}");
            ExitCode::SUCCESS
        }
        None => {
            let codes = crate::explain::all_codes();
            let found = crate::suggest::closest(&code.to_ascii_uppercase(), codes.iter().map(String::as_str));
            eprintln!("basil: no diagnostic code `{code}`{}", crate::suggest::did_you_mean(&found).map(|h| format!("; {h}")).unwrap_or_default());
            ExitCode::from(2)
        }
    }
}

/// After the error count: one line naming `--explain` for the first error code that has a
/// long explanation.
fn explain_hint(items: &[crate::diag::Diagnostic]) {
    if let Some(d) = items.iter().find(|d| d.severity == Severity::Error && crate::explain::ENTRIES.iter().any(|e| e.code == d.code)) {
        eprintln!("basil: `basil --explain {}` explains this error with an example", d.code);
    }
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");
    ExitCode::from(2)
}

/// `--dual`: run this compiler twice with the other options as given: once as the optimised release and once as an
/// unoptimised `-g --keep-vars` build written beside it as `<stem>_debug.*`.
fn build_dual(file: &Path, out_hex: Option<&Path>) -> ExitCode {
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            eprintln!("basil: cannot find myself to run the two builds: {e}");
            return ExitCode::from(1);
        }
    };
    let release = out_hex.map(Path::to_path_buf).unwrap_or_else(|| file.with_extension("hex"));
    let stem = release.file_stem().and_then(|s| s.to_str()).unwrap_or("out").to_string();
    let debug_hex = release.with_file_name(format!("{stem}_debug.hex"));
    // Everything the user passed except --dual, -g, -O*, --keep-vars and -o, which each build sets itself.
    let mut common = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--dual" | "-g" | "-O0" | "-O1" | "-O2" | "-Os" | "--keep-vars" => {}
            "-o" => {
                args.next();
            }
            _ => common.push(a),
        }
    }
    let runs: [(&str, Vec<String>, &Path); 2] = [
        ("release", vec!["-O2".into()], &release),
        ("debug", vec!["-O0".into(), "-g".into(), "--keep-vars".into()], &debug_hex),
    ];
    for (name, extra, out) in runs {
        eprintln!("basil: {name} build -> {}", out.display());
        let ok = std::process::Command::new(&exe).args(&common).args(&extra).arg("-o").arg(out).status().map(|s| s.success()).unwrap_or(false);
        if !ok {
            eprintln!("basil: the {name} build failed");
            return ExitCode::from(1);
        }
    }
    ExitCode::SUCCESS
}
