//! Lowers the checked tree to the IR (`ir.rs`).
//!
//! Everything the semantic pass recorded (types, constants, evaluation widths, name
//! resolutions) is consumed here; the code generator never looks at the AST. M4 covers scalar
//! programs: Boolean, Bit, Char and the 8/16/32-bit integers, device registers and register
//! bits, routines with by-value parameters, and the structured statements. One-dimensional
//! arrays of integers and Char (no initialisers yet) are indexed through `Place::idx`. Strings
//! are Null-terminated RAM objects handled by `St::StrSet` and `ExK::StrEq`; literals live in
//! program memory. Structures are laid out field after field (`layout`); a field is a byte
//! offset into the variable, so member access is the same `Place` arithmetic as arrays, and
//! whole structures are cleared and copied with `St::ClearMem`/`St::Copy`. Interrupt handlers are
//! routines nobody calls (`Program::isrs`); `Save` and `Enable`/`Disable` become `St::Save`/`St::Int`. A Float is a
//! 32-bit pattern; its arithmetic, comparisons and conversions are calls into `lib/floatlib.bas`. Events
//! report `E-BACKEND`.

use crate::ast::*;
use crate::diag::{Diagnostics, Span};
use crate::ir::*;
use crate::project::Project;
use crate::sema::{Analysis, Res, SymKind};
use crate::types::*;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// Width and signedness of a scalar type, or None for types the back end cannot hold yet.
fn nat(t: &Ty) -> Option<(u8, bool)> {
    match t {
        Ty::Bool | Ty::Bit | Ty::Char | Ty::EventVar(_) | Ty::EventAny(_) => Some((8, false)),
        Ty::Int(w, s) => Some((*w, *s)),
        // A Float is held as its 32-bit pattern; the arithmetic is the FloatLib routines.
        Ty::Float => Some((32, false)),
        _ => None,
    }
}

/// The container of a `BitField`: a byte, or the aligned word of a register when the field is wider
/// than a byte or crosses from one byte to the next (only the 16-bit registers of the dsPIC33 have those).
fn bf_bits(shift: u8, width: u8) -> u8 {
    if shift + width > 8 { 16 } else { 8 }
}

fn bf_ty(shift: u8, width: u8) -> Ty {
    if bf_bits(shift, width) == 16 { WORD } else { BYTE }
}

/// The bits a constant stores as in an object of type `ty` (a Float is its binary32 pattern).
fn cval_for(c: &CVal, ty: &Ty) -> u32 {
    match (ty, c) {
        (Ty::Float, CVal::Float(f)) => (*f as f32).to_bits(),
        (Ty::Float, CVal::Int(i)) => (*i as f32).to_bits(),
        _ => cval_u32(c),
    }
}

/// The integer a constant stores as; a one-character string is a Char.
fn cval_u32(c: &CVal) -> u32 {
    match c {
        CVal::Int(i) => *i as u32,
        CVal::Bool(b) => *b as u32,
        CVal::Str(s) if s.len() == 1 => s.as_bytes()[0] as u32,
        _ => 0,
    }
}

fn sign_extend(v: u32, w: u8) -> i64 {
    if w >= 32 {
        v as i32 as i64
    } else if v & (1 << (w - 1)) != 0 {
        (v | !mask(w)) as i32 as i64
    } else {
        v as i64
    }
}

/// |x| = x + ((-2x) & mask), mask = all ones when x < 0. `x` is signed.
pub fn abs_expand(x: Ex) -> Ex {
    let (w, s) = (x.w, x.signed);
    let neg = Ex::boolean(ExK::Cmp(CmpKind::Lt, Box::new(x.clone()), Box::new(Ex::konst(0, w, s))));
    let mask = Ex::new(ExK::Neg(Box::new(conv(neg, w, s))), w, s);
    let twice = Ex::new(ExK::Bin(BinKind::Add, Box::new(x.clone()), Box::new(x.clone())), w, s);
    let minus_twice = Ex::new(ExK::Neg(Box::new(twice)), w, s);
    let pick = Ex::new(ExK::Bin(BinKind::And, Box::new(minus_twice), Box::new(mask)), w, s);
    Ex::new(ExK::Bin(BinKind::Add, Box::new(x), Box::new(pick)), w, s)
}

/// Min = b + ((a - b) & mask) with mask all ones when a < b; Max the same with a > b. `a` and `b` have the result's width.
pub fn minmax_expand(max: bool, a: Ex, b: Ex) -> Ex {
    let (w, s) = (a.w, a.signed);
    let kind = if max { CmpKind::Gt } else { CmpKind::Lt };
    let pick_a = Ex::boolean(ExK::Cmp(kind, Box::new(a.clone()), Box::new(b.clone())));
    let mask = Ex::new(ExK::Neg(Box::new(conv(pick_a, w, false))), w, s);
    let diff = Ex::new(ExK::Bin(BinKind::Sub, Box::new(a), Box::new(b.clone())), w, s);
    let pick = Ex::new(ExK::Bin(BinKind::And, Box::new(diff), Box::new(mask)), w, s);
    Ex::new(ExK::Bin(BinKind::Add, Box::new(b), Box::new(pick)), w, s)
}

/// The low byte of a shift of a 16-bit variable by a constant, built from byte operations: `Byte(x << k)` is
/// `Byte(x) << k`, and `Byte(x >> k)` is `Byte(x) >> k Or Byte(x >> 8) << (8 - k)` (or the high byte shifted
/// by `k - 8`), so no 16-bit shift runs. Only for a plain variable, which is read twice.
fn narrow_shift(ex: &Ex, w: u8, signed: bool) -> Option<Ex> {
    let ExK::Bin(op @ (BinKind::Shl | BinKind::Shr), a, k) = &ex.k else { return None };
    let k = k.as_const()?;
    let ExK::Load(p) = &a.k else { return None };
    // A program variable only: a device register pair (TMR0, TMR1) is read low byte first, whatever the shift.
    if w != 8 || ex.w != 16 || a.w != 16 || !matches!(p.base, Base::Var(_)) || p.idx.is_some() || p.dbit.is_some() || p.indirect() || p.bit.is_some() {
        return None;
    }
    // Byte `n` of the variable (little-endian), read in place.
    let part = |n: u32, s: bool| Ex::new(ExK::Load(Place { off: p.off + n, ty: Ty::Int(8, s), ..p.clone() }), 8, s);
    let sh = |op: BinKind, x: Ex, n: u32, s: bool| Ex::new(ExK::Bin(op, Box::new(x), Box::new(Ex::konst(n, 8, false))), 8, s);
    let out = match op {
        BinKind::Shl if (1..8).contains(&k) => sh(BinKind::Shl, part(0, false), k, false),
        // Below 4 places the 16-bit shift (one rotate per place per byte) is no longer than the two byte shifts and the Or.
        BinKind::Shr if (4..8).contains(&k) => {
            let lo = sh(BinKind::Shr, part(0, false), k, false);
            let hi = sh(BinKind::Shl, part(1, false), 8 - k, false);
            Ex::new(ExK::Bin(BinKind::Or, Box::new(lo), Box::new(hi)), 8, false)
        }
        BinKind::Shr if (8..16).contains(&k) => {
            let s = a.signed;
            if k == 8 { part(1, s) } else { sh(BinKind::Shr, part(1, s), k - 8, s) }
        }
        _ => return None,
    };
    Some(if out.signed == signed { out } else if matches!(out.k, ExK::Load(_)) { Ex { signed, ..out } } else { Ex::new(ExK::Conv(Box::new(out)), 8, signed) })
}

/// Converts `ex` to `w`/`signed`, extending by the operand's own signedness.
pub fn conv(ex: Ex, w: u8, signed: bool) -> Ex {
    if ex.w == w && ex.signed == signed {
        return ex;
    }
    if let ExK::Const(v) = ex.k {
        let val = if ex.signed { sign_extend(v, ex.w) } else { v as i64 };
        return Ex::konst(val as u32, w, signed);
    }
    if ex.w == w && matches!(ex.k, ExK::Load(_)) {
        return Ex { signed, ..ex };
    }
    if let Some(n) = narrow_shift(&ex, w, signed) {
        return n;
    }
    Ex::new(ExK::Conv(Box::new(ex)), w, signed)
}

/// Where one field of a structure sits: `off` bytes from its start, or bit `bit` of that byte.
/// What `PinMode`, `PinSet`/`PinClear` and `PinPullup` do to the pin's registers.
enum PinOp {
    Mode(String),
    Latch(bool),
    Pullup(bool),
}

struct FieldLay {
    name: String,
    off: u32,
    bit: Option<u8>,
    ty: Ty,
}

struct FuncInfo {
    id: FuncId,
    asm: String,
    params: Vec<(VarId, Option<Ex>)>,
    result: Option<VarId>,
    /// Where a `Reentrant` function's structure or String result is left for the caller: a static object
    /// that the recursive call's frame restore does not touch. The routine copies `Result` into it on every return.
    out: Option<VarId>,
    /// `ByVal` structure and String parameters: the pointer the caller passes, and the routine's own copy.
    copies: Vec<(VarId, VarId)>,
}

/// The shared routine that calls whichever handler an event variable holds: its first parameter is
/// the variable's value, the rest are the event's arguments.
struct EvDisp {
    sig: Vec<Ty>,
    id: FuncId,
    idv: VarId,
    pvs: Vec<VarId>,
}

pub struct Lowerer<'a> {
    proj: &'a Project,
    a: &'a Analysis,
    diags: &'a mut Diagnostics,
    vars: Vec<Var>,
    funcs: Vec<Option<Func>>,
    label_names: Vec<String>,
    sym_var: HashMap<usize, VarId>,
    sym_alias: HashMap<usize, Place>,
    sym_func: HashMap<usize, FuncInfo>,
    /// Symbols the back end cannot represent yet, with a description for the message.
    unsupported: HashMap<usize, String>,
    unit_syms: HashMap<(usize, String), usize>,
    routines: HashMap<usize, &'a Routine>,
    event_decls: HashMap<usize, &'a EventDecl>,
    /// Event handlers that are referenced, in order; an event variable holds the 1-based index (0 = none).
    event_order: Vec<usize>,
    /// The routines that call the handler an event variable holds, one per parameter list.
    event_disp: Vec<EvDisp>,
    struct_decls: HashMap<usize, &'a StructDecl>,
    layouts: HashMap<usize, Rc<Vec<FieldLay>>>,
    queue: Vec<usize>,
    asm_names: HashSet<String>,
    cur_func: Option<FuncId>,
    cur_asm: String,
    cur_result: Option<(VarId, String)>,
    /// The `Result` object and static copy of the `Reentrant` structure or String function being lowered.
    cur_out: Option<(VarId, VarId)>,
    /// Statements the expression being lowered needs run first (a String or structure function result passed on, `Val`);
    /// `with_pre` puts them in front of the statement.
    pre: Vec<S>,
    labels: HashMap<String, LabelId>,
    hidden: u32,
    /// Static buffers holding string literals passed to `ByRefConst` parameters.
    lits: HashMap<Vec<u8>, VarId>,
    /// Statements that run before the program body (they fill those buffers).
    startup: Vec<S>,
    /// Constant tables in program memory: `Const` arrays and array initialisers.
    flash: Vec<FlashObj>,
    /// The flash table of each `Const` array symbol.
    sym_flash: HashMap<usize, usize>,
    /// RAM copies of constant arrays passed to `ByRefConst` parameters (by flash table).
    flash_copies: HashMap<usize, VarId>,
    /// Array parameters whose run-time length (`Bound`) the routine reads.
    len_used: HashSet<VarId>,
    /// Bit and Boolean arrays stored eight elements to a byte (D47).
    packed: HashSet<VarId>,
    /// `(callee parameter, caller parameter)`: an array parameter passed on to another one.
    len_fwd: Vec<(VarId, VarId)>,
    isrs: Vec<(FuncId, Level)>,
    externs: Vec<ExternSig>,
    exports: Vec<ExportSig>,
    ext_funcs: Vec<FuncId>,
    n_saves: usize,
    /// Nesting depth of `Save` blocks being lowered.
    in_save: u32,
    /// Lowering the body of an interrupt handler.
    in_isr: bool,
    /// The FloatLib routines called so far: their calls change nothing but the scratch registers.
    flt_funcs: HashSet<FuncId>,
    plan: FloatPlan,
    sites: FloatSites,
    failed: bool,
}

/// Which of the small FloatLib special cases the program uses. Each one adds a library routine, so it only
/// pays when its call sites save more than the routine costs (see `FloatPlan::for_sites`).
#[derive(Clone, Copy)]
struct FloatPlan {
    /// `x * 2^k`, `x / 2^k` by `FScale`.
    scale: bool,
    /// A compare with zero by `FSign`.
    sign: bool,
    /// A Byte / Word source by `FFromByte` / `FFromWord`.
    small: bool,
}

/// How many places in the program could use each special case, and how many need the general routine.
#[derive(Default)]
struct FloatSites {
    mul_scale: u32,
    div_scale: u32,
    mul_other: u32,
    div_other: u32,
    zero_cmp: u32,
    other_cmp: u32,
    from_byte: u32,
    from_word: u32,
    from_long: u32,
}

// Library sizes in words on the PIC18 core, and the words each use of a special case saves at its call site.
const W_FMUL: u32 = 158;
const W_FDIV: u32 = 141;
const W_CMP: u32 = 61;
const W_FSCALE: u32 = 53;
const W_FSIGN: u32 = 20;
const W_FFROMBYTE: u32 = 14;
const W_FFROMWORD: u32 = 16;
const W_FFROMLONG: u32 = 26;

impl FloatPlan {
    fn all() -> FloatPlan {
        FloatPlan { scale: true, sign: true, small: true }
    }

    /// The special cases whose library routine costs less than the code they save or the routines they let drop out.
    fn for_sites(n: &FloatSites) -> FloatPlan {
        let lib = |used: bool, w: u32| if used { w } else { 0 };
        // Scaling: FMul / FDiv leave the image when only scaling sites use them.
        let scale_sites = n.mul_scale + n.div_scale;
        let without = lib(n.mul_scale + n.mul_other > 0, W_FMUL) + lib(n.div_scale + n.div_other > 0, W_FDIV);
        let with = lib(scale_sites > 0, W_FSCALE) + lib(n.mul_other > 0, W_FMUL) + lib(n.div_other > 0, W_FDIV);
        let scale = with < without + 3 * scale_sites;
        // Zero compares: four `clrf` per site, and `Cmp` leaves the image when nothing else compares.
        let with = lib(n.zero_cmp > 0, W_FSIGN) + lib(n.other_cmp > 0, W_CMP);
        let without = lib(n.zero_cmp + n.other_cmp > 0, W_CMP) + 4 * n.zero_cmp;
        let sign = with < without;
        // Byte / Word sources: three or two `clrf` per site against the entry routines; `FFromLong` is the general one.
        let (b, w) = (n.from_byte, n.from_word);
        let with = lib(b > 0, W_FFROMBYTE) + lib(w > 0, W_FFROMWORD) + lib(n.from_long > 0, W_FFROMLONG);
        let without = lib(b + w + n.from_long > 0, W_FFROMLONG) + 3 * b + 2 * w;
        let small = with < without;
        FloatPlan { scale, sign, small }
    }
}

/// Lowers the program. A program that uses Float is lowered once to count the places where the Float special
/// cases apply, then again with the cases that save space.
pub fn lower(proj: &Project, a: &Analysis, diags: &mut Diagnostics) -> Option<Program> {
    let uses_float = proj.units.iter().any(|u| u.path.file_stem().is_some_and(|f| f == "floatlib"));
    if !uses_float {
        return lower_with(proj, a, diags, FloatPlan::all(), &mut FloatSites::default());
    }
    let mut sites = FloatSites::default();
    lower_with(proj, a, &mut Diagnostics { items: Vec::new() }, FloatPlan::all(), &mut sites);
    lower_with(proj, a, diags, FloatPlan::for_sites(&sites), &mut FloatSites::default())
}

fn lower_with(proj: &Project, a: &Analysis, diags: &mut Diagnostics, plan: FloatPlan, sites: &mut FloatSites) -> Option<Program> {
    let device = a.device.as_ref()?;
    let mut lw = Lowerer {
        proj,
        a,
        diags,
        vars: Vec::new(),
        funcs: Vec::new(),
        label_names: Vec::new(),
        sym_var: HashMap::new(),
        sym_alias: HashMap::new(),
        sym_func: HashMap::new(),
        unsupported: HashMap::new(),
        unit_syms: HashMap::new(),
        routines: HashMap::new(),
        event_decls: HashMap::new(),
        event_order: Vec::new(),
        event_disp: Vec::new(),
        struct_decls: HashMap::new(),
        layouts: HashMap::new(),
        queue: Vec::new(),
        asm_names: HashSet::new(),
        cur_func: None,
        cur_asm: String::new(),
        cur_result: None,
        cur_out: None,
        pre: Vec::new(),
        labels: HashMap::new(),
        hidden: 0,
        lits: HashMap::new(),
        startup: Vec::new(),
        flash: Vec::new(),
        sym_flash: HashMap::new(),
        flash_copies: HashMap::new(),
        len_used: HashSet::new(),
        packed: HashSet::new(),
        len_fwd: Vec::new(),
        isrs: Vec::new(),
        externs: Vec::new(),
        exports: Vec::new(),
        ext_funcs: Vec::new(),
        n_saves: 0,
        in_save: 0,
        in_isr: false,
        flt_funcs: HashSet::new(),
        plan,
        sites: FloatSites::default(),
        failed: false,
    };
    for (id, s) in a.symbols.iter().enumerate() {
        if !s.local && s.unit != usize::MAX {
            lw.unit_syms.entry((s.unit, s.name.to_ascii_lowercase())).or_insert(id);
        }
    }
    for lu in &proj.units {
        for d in &lu.unit.decls {
            if let DeclKind::Routine(r) = &d.kind
                && !r.forward
                && let Some(&sym) = a.decl_syms.get(&r.name.span)
            {
                lw.routines.insert(sym, r);
            }
            if let DeclKind::Event(e) = &d.kind
                && let Some(&sym) = a.decl_syms.get(&e.name.span)
            {
                lw.event_decls.insert(sym, e);
            }
            if let DeclKind::Structure(sd) = &d.kind
                && let Some(&sym) = a.decl_syms.get(&sd.name.span)
            {
                lw.struct_decls.insert(sym, sd);
            }
        }
    }

    let mut main_body = Vec::new();
    for (ui, lu) in proj.units.iter().enumerate() {
        lw.labels.clear();
        lw.cur_func = None;
        lw.cur_asm = unit_prefix(proj, ui);
        for d in &lu.unit.decls {
            lw.decl_pre(d, ui, &mut main_body);
        }
        let mut body = lw.block(&lu.unit.stmts, ui);
        main_body.append(&mut body);
    }
    // An exported routine is lowered although no Basic code calls it.
    for &sym in &a.exports {
        let span = a.symbols[sym].span;
        lw.func_of(sym, span);
    }
    while let Some(sym) = lw.queue.pop() {
        lw.lower_routine(sym);
    }
    lw.finish_event_dispatch();
    if !lw.pre.is_empty() {
        lw.err("E-BACKEND", Span::default(), "internal: statements an expression needed were left behind");
    }
    for &sym in &a.exports {
        lw.export_thunk(sym);
    }
    *sites = std::mem::take(&mut lw.sites);
    if lw.failed {
        return None;
    }

    let main_body = {
        let mut b = std::mem::take(&mut lw.startup);
        b.append(&mut main_body);
        b
    };

    // Configuration words: the device's defaults overlaid with the program's settings.
    let mut config = Vec::new();
    for reg in &device.config {
        if reg.implemented == 0 {
            continue;
        }
        let mut v = reg.default;
        for cs in a.config.iter().filter(|c| c.register.eq_ignore_ascii_case(&reg.name)) {
            if let Some(f) = reg.fields.iter().find(|f| f.name.eq_ignore_ascii_case(&cs.field)) {
                let m = ((1u32 << f.width) - 1) << f.pos;
                v = (v & !m) | ((cs.value << f.pos) & m);
            }
        }
        // Bits the pack's `implemented` mask leaves out stay at their unprogrammed value (1), as Microchip's
        // compiler writes them: on the PIC18-Q41 the mask omits DEBUG (CONFIG7 bit 5) and WRTAPP (CONFIG8
        // bit 7), which are real bits whose 0 means "debug mode" and "application block write-protected"
        // [DS40002214G 8.6 p.53, 8.1 p.43]; clearing them made self-writes to program flash fail.
        config.push((reg.name.clone(), reg.addr, v as u16));
    }

    // The data EEPROM image: each run of given bytes at the part's EEPROM address (a word address on the PIC16).
    let mut edata: Vec<(u32, Vec<u8>)> = Vec::new();
    for (i, b) in a.edata.iter().enumerate() {
        let Some(b) = *b else { continue };
        match edata.last_mut() {
            Some((at, run)) if *at as usize + run.len() == device.memory.eeprom.start as usize + i => run.push(b),
            _ => edata.push((device.memory.eeprom.start + i as u32, vec![b])),
        }
    }

    let mut structs = std::collections::HashMap::new();
    for sid in 0..a.symbols.len() {
        let SymKind::Struct { fields, size } = a.symbols[sid].kind.clone() else { continue };
        let Some(lay) = lw.layout(sid) else { continue };
        let fields = lay
            .iter()
            .filter(|l| l.bit.is_none() && !matches!(l.ty, Ty::BitField { .. }))
            .map(|l| (fields.iter().find(|f| f.name.to_ascii_lowercase() == l.name).map_or(l.name.clone(), |f| f.name.clone()), l.off, l.ty.clone()))
            .collect();
        structs.insert(sid, crate::ir::StructDbg { name: a.symbols[sid].name.clone(), size, fields });
    }
    let main = Func { asm: "__main".into(), name: "main".into(), params: vec![], result: None, body: main_body, span: Span::default(), reg: false, ext: false, no_inline: false };
    let mut funcs: Vec<Func> = lw.funcs.into_iter().map(|f| f.expect("every queued routine is lowered")).collect();
    let mut main = main;
    strip_unused_lengths(&mut lw.vars, &lw.len_used, &lw.len_fwd, &mut funcs, &mut main);
    Some(Program {
        structs,
        exports: lw.exports,
        ext_funcs: lw.ext_funcs,
        externs: lw.externs,
        cfiles: a.cfiles.clone(),
        vars: lw.vars,
        funcs,
        flash: lw.flash,
        main,
        label_names: lw.label_names,
        device: device.device.name.clone(),
        clock_mhz: a.clock_mhz.unwrap_or(0.0),
        config,
        edata,
        isrs: lw.isrs,
        n_saves: lw.n_saves,
        isr_shadow: a.options.isr_shadow,
        fetch_nop: a.options.fetch_nop,
        speed: a.options.optimize == crate::sema::Optimize::Speed,
    })
}

/// 2 for a type that holds a word or larger value (it must start on an even address on the dsPIC33), else 1.
fn ty_align(ty: &Ty) -> u32 {
    match ty {
        Ty::Int(w, _) if *w >= 16 => 2,
        Ty::Float | Ty::Struct(_) => 2,
        Ty::Array(e, _) => ty_align(e),
        _ => 1,
    }
}

/// The vector a handler with this priority (`ipLow` = 1, `ipHigh` = 2) serves.
fn level_of(priority: &Option<i64>) -> Level {
    match priority {
        None => Level::Single,
        Some(2) => Level::High,
        Some(_) => Level::Low,
    }
}

fn unit_prefix(proj: &Project, ui: usize) -> String {
    let n = proj.units[ui].unit.name.as_ref().map(|n| n.name.clone()).unwrap_or_else(|| "MAIN".into());
    sanitize(&n)
}

fn sanitize(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' }).collect()
}

impl<'a> Lowerer<'a> {
    fn err(&mut self, code: &'static str, span: Span, msg: impl Into<String>) {
        self.failed = true;
        self.diags.error(code, span, msg);
    }

    fn unsupported(&mut self, span: Span, what: &str) {
        self.err("E-BACKEND", span, format!("{what} is not supported by the back end yet (some array and by-reference forms and a few intrinsics are not implemented yet)"));
    }

    fn unique(&mut self, base: String) -> String {
        let mut n = base.clone();
        let mut i = 2;
        while !self.asm_names.insert(n.clone()) {
            n = format!("{base}_{i}");
            i += 1;
        }
        n
    }

    /// Size in bytes of a type, structures included.
    fn size_of(&self, ty: &Ty) -> u32 {
        let a = self.a;
        ty.size_bytes(&|s| match &a.symbols[s].kind {
            SymKind::Struct { size, .. } => *size,
            _ => 0,
        })
    }

    /// The fields of a structure with their offsets. Fields follow one another; an alias field
    /// (a union member such as `Flag As Val.0`) is placed by following its designator from the
    /// field it names.
    fn layout(&mut self, sid: usize) -> Option<Rc<Vec<FieldLay>>> {
        if let Some(l) = self.layouts.get(&sid) {
            return Some(l.clone());
        }
        let SymKind::Struct { fields, .. } = &self.a.symbols[sid].kind else { return None };
        let sd = *self.struct_decls.get(&sid)?;
        let mut lay: Vec<FieldLay> = Vec::new();
        let mut off = 0;
        for f in fields {
            let key = f.name.to_ascii_lowercase();
            if let Some((o, shift, width)) = f.bf {
                // Packed into the byte at `o`; later fields follow that byte.
                off = o + 1;
                if width == 1 {
                    lay.push(FieldLay { name: key, off: o, bit: Some(shift), ty: Ty::Bit });
                } else {
                    lay.push(FieldLay { name: key, off: o, bit: None, ty: Ty::BitField { shift, width } });
                }
                continue;
            }
            if !f.alias {
                // The same alignment the structure's size was computed with (sema `struct_decl`).
                if self.a.device.as_ref().is_some_and(|d| d.device.family == "dspic33") && ty_align(&f.ty) == 2 {
                    off = (off + 1) & !1;
                }
                lay.push(FieldLay { name: key, off, bit: None, ty: f.ty.clone() });
                off += self.size_of(&f.ty);
                continue;
            }
            let ast = sd.fields.iter().find(|x| x.name.key() == key)?;
            let AsClause::Designator(d) = &ast.as_clause else { return None };
            let head = lay.iter().find(|x| x.name == d.head.key())?;
            // Followed on a stand-in place; only the offset, bit and type it ends on are used.
            let start = Place { base: Base::Abs { addr: 0, name: String::new() }, off: head.off, bit: head.bit, idx: None, dbit: None, ty: head.ty.clone() };
            let end = self.apply_parts(start, &d.parts, 0, d.span)?;
            lay.push(FieldLay { name: key, off: end.off, bit: end.bit, ty: end.ty });
        }
        let lay = Rc::new(lay);
        self.layouts.insert(sid, lay.clone());
        Some(lay)
    }

    fn new_var(&mut self, asm: String, name: &str, ty: Ty, kind: VarKind, init: Option<u32>) -> VarId {
        let bytes = self.size_of(&ty);
        let asm = self.unique(asm);
        self.vars.push(Var { asm, name: name.to_string(), ty, bytes, kind, owner: self.cur_func, init, by_ref: false, volatile: false });
        self.vars.len() - 1
    }

    /// A table in program memory holding `vals` as little-endian elements of `size` bytes.
    fn new_flash(&mut self, vals: &[u32], size: u32) -> usize {
        let mut bytes = Vec::new();
        for &v in vals {
            for i in 0..size {
                bytes.push((v >> (8 * i)) as u8);
            }
        }
        let asm = self.unique(format!("__CA{}", self.flash.len()));
        self.flash.push(FlashObj { asm, bytes, alias: None });
        self.flash.len() - 1
    }

    /// The value of a constant-table element at a compile-time position, if `p` names one.
    fn flash_const(&self, p: &Place) -> Option<Ex> {
        let Base::Flash(f) = p.base else { return None };
        let (w, s) = nat(&p.ty)?;
        if p.idx.is_some() || p.bit.is_some() {
            return None;
        }
        let bytes = &self.flash[f].bytes;
        let mut v = 0u32;
        for i in 0..(w as usize / 8) {
            v |= (*bytes.get(p.off as usize + i)? as u32) << (8 * i);
        }
        Some(Ex::konst(v, w, s))
    }

    /// A RAM copy of a constant table, filled at start-up, for a `ByRefConst` argument.
    fn flash_copy(&mut self, f: usize, ty: &Ty, span: Span) -> Place {
        let v = match self.flash_copies.get(&f) {
            Some(&v) => v,
            None => {
                let saved = self.cur_func.take();
                let v = self.new_var(format!("__CACOPY{f}"), "(constant array)", ty.clone(), VarKind::Hidden, None);
                self.cur_func = saved;
                self.flash_copies.insert(f, v);
                let bytes = self.flash[f].bytes.len() as u32;
                let dst = Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
                let src = Place { base: Base::Flash(f), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
                self.startup.push(S { st: St::Copy { dst, src, bytes }, span });
                v
            }
        };
        Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() }
    }

    fn hidden_var(&mut self, ty: Ty) -> Place {
        self.hidden += 1;
        let asm = format!("{}__H{}", self.cur_asm, self.hidden);
        let v = self.new_var(asm, "(hidden)", ty.clone(), VarKind::Hidden, None);
        Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty }
    }

    // ---- declarations --------------------------------------------------------------------

    /// Declares the variables and aliases of one declaration. Local declarations append their
    /// initialisers to `inits`.
    fn decl(&mut self, d: &'a Decl, ui: usize, inits: &mut Vec<S>) {
        match &d.kind {
            DeclKind::Dim(dim) => self.dim(dim, ui, inits),
            DeclKind::Symbol(name, e) => {
                let Some(&sym) = self.a.decl_syms.get(&name.span) else { return };
                if matches!(self.a.symbols[sym].kind, SymKind::Alias { .. })
                    && let ExprKind::Designator(dd) = &e.kind
                    && let Some(p) = self.place_of(dd)
                {
                    self.sym_alias.insert(sym, p);
                }
            }
            DeclKind::Interrupt(i) => self.lower_interrupt(i, ui),
            DeclKind::Const(_) | DeclKind::Event(_) | DeclKind::Structure(_) | DeclKind::EventType(..) | DeclKind::Routine(_) => {}
        }
    }

    /// An interrupt handler is a routine nobody calls: its own frame (never overlaid, see
    /// `codegen::independent`), no parameters and no result.
    fn lower_interrupt(&mut self, i: &'a InterruptDecl, ui: usize) {
        let Some(&sym) = self.a.decl_syms.get(&i.name.span) else { return };
        let SymKind::Interrupt { priority } = &self.a.symbols[sym].kind else { return };
        let dspic = self.a.device.as_ref().is_some_and(|d| d.device.family == "dspic33");
        // The dsPIC33 has one vector per source, so the priority is not a level: it goes to the source's IPCx field at start-up.
        let level = if dspic { Level::Single } else { level_of(priority) };
        if dspic && let Some(p) = *priority {
            self.set_isr_priority(&i.name, p as u32);
        }
        let id = self.funcs.len();
        self.funcs.push(None);
        let asm = self.unique(format!("{}_{}", unit_prefix(self.proj, ui), sanitize(&i.name.name)));
        self.asm_names.insert(format!("{asm}__TMP"));
        let saved = (self.cur_func, std::mem::take(&mut self.cur_asm), std::mem::take(&mut self.labels), self.cur_result.take());
        self.cur_func = Some(id);
        self.cur_asm = asm.clone();
        let mut body = Vec::new();
        for d in &i.body.decls {
            self.decl_pre(d, ui, &mut body);
        }
        self.in_isr = true;
        let mut rest = self.block(&i.body.stmts, ui);
        self.in_isr = false;
        body.append(&mut rest);
        let mut entry = self.entry_clears(id, &body, i.name.span);
        entry.append(&mut body);
        self.funcs[id] = Some(Func { asm, name: i.name.name.clone(), params: vec![], result: None, body: entry, span: i.name.span, reg: false, ext: false, no_inline: false });
        self.isrs.push((id, level));
        self.cur_func = saved.0;
        self.cur_asm = saved.1;
        self.labels = saved.2;
        self.cur_result = saved.3;
    }

    /// Start-up code that writes `prio` to the priority field (`<source>IP` of an `IPCx` register) of the dsPIC33 interrupt source `name`.
    fn set_isr_priority(&mut self, name: &Ident, prio: u32) {
        let field = format!("{}IP", name.name);
        let found = self.a.device.as_ref().and_then(|dv| {
            dv.sfr
                .iter()
                .filter(|s| s.name.len() > 3 && s.name[..3].eq_ignore_ascii_case("IPC"))
                .find_map(|s| s.fields.iter().find(|f| f.name.eq_ignore_ascii_case(&field)).map(|f| (s.addr, s.name.clone(), f.pos, f.width)))
        });
        let Some((addr, reg, pos, width)) = found else {
            self.err("E-ISR-PRIO", name.span, format!("`{}` has no priority field `{field}` in an IPC register: name the handler after the interrupt source", name.name));
            return;
        };
        let place = Place { base: Base::Abs { addr, name: reg }, off: u32::from(pos / 8), bit: None, idx: None, dbit: None, ty: Ty::BitField { shift: pos % 8, width } };
        if let Some(st) = self.field_write(&place, pos % 8, width, Ex::konst(prio, 8, false), name.span) {
            Self::push(&mut self.startup, st, name.span);
        }
    }

    /// Runs `f` with an empty `pre` and puts what it leaves there in front of what it wrote.
    fn with_pre(&mut self, out: &mut Vec<S>, f: impl FnOnce(&mut Self, &mut Vec<S>)) {
        let outer = std::mem::take(&mut self.pre);
        let mut body = Vec::new();
        f(self, &mut body);
        out.append(&mut self.pre);
        out.append(&mut body);
        self.pre = outer;
    }

    fn decl_pre(&mut self, d: &'a Decl, ui: usize, inits: &mut Vec<S>) {
        self.with_pre(inits, |this, out| this.decl(d, ui, out));
    }

    fn dim(&mut self, dim: &'a DimDecl, ui: usize, inits: &mut Vec<S>) {
        // A `Static` local is initialised once, before the main program, not at each entry.
        let mut once = Vec::new();
        let inits = if dim.is_static { &mut once } else { inits };
        for it in &dim.items {
            let Some(&sym) = self.a.decl_syms.get(&it.name.span) else { continue };
            match self.a.symbols[sym].kind.clone() {
                SymKind::Var { ty } => {
                    let array = match &ty {
                        Ty::Array(elem, _) => {
                            if nat(elem).is_none() && !matches!(**elem, Ty::Struct(_) | Ty::Str(_)) {
                                self.unsupported_sym(sym, &format!("an array of {elem}"));
                                continue;
                            }
                            true
                        }
                        _ => false,
                    };
                    let string = matches!(ty, Ty::Str(_));
                    let record = matches!(ty, Ty::Struct(_));
                    if !array && !string && !record && nat(&ty).is_none() {
                        self.unsupported_sym(sym, &format!("a variable of type {ty}"));
                        continue;
                    }
                    let init_e = it.init.as_ref().or(dim.trailing_init.as_ref());
                    let init = if string || array { None } else { init_e.and_then(|e| self.a.consts.get(&e.id)).map(|c| cval_for(c, &ty)) };
                    let init = init.map(|v| v & mask(nat(&ty).map_or(32, |t| t.0)));
                    let s = &self.a.symbols[sym];
                    let asm = if s.local { format!("{}__{}", self.cur_asm, sanitize(&s.name)) } else { format!("{}_{}", unit_prefix(self.proj, ui), sanitize(&s.name)) };
                    let name = s.name.clone();
                    let local = s.local;
                    // A `Static` local is a global with a local name: its own address, never
                    // overlaid, cleared and initialised once at start-up instead of at each entry.
                    let local = local && !dim.is_static;
                    let kind = if local { VarKind::Local } else { VarKind::Global };
                    let v = self.new_var(asm, &name, ty.clone(), kind, init.filter(|&i| i != 0 || local));
                    if !local {
                        self.vars[v].owner = None;
                    }
                    self.vars[v].volatile = dim.is_volatile;
                    self.sym_var.insert(sym, v);
                    if let Ty::Array(e, n) = &ty
                        && matches!(**e, Ty::Bit | Ty::Bool)
                        && !self.a.unpackable.contains(&sym)
                    {
                        self.packed.insert(v);
                        self.vars[v].bytes = n.div_ceil(8);
                    }
                    if let (Ty::Str(cap), Some(e)) = (&ty, init_e) {
                        let dst = Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
                        self.str_assign(dst, *cap, e, it.name.span, inits);
                    }
                    let nested = matches!(&ty, Ty::Array(e, _) if matches!(**e, Ty::Struct(_) | Ty::Str(_) | Ty::Array(..)));
                    if matches!(ty, Ty::Struct(_)) || nested {
                        let list: Vec<&'a Expr> = match (it.list.as_ref().or(dim.trailing_list.as_ref()), init_e) {
                            (Some(l), _) => l.iter().collect(),
                            (None, Some(e)) => vec![e],
                            _ => Vec::new(),
                        };
                        self.aggregate_init(v, &ty, &list, it.name.span, inits);
                    } else if let Ty::Array(elem, _) = &ty {
                        let list: Option<Vec<&'a Expr>> = match (it.list.as_ref().or(dim.trailing_list.as_ref()), init_e) {
                            (Some(l), _) => Some(l.iter().collect()),
                            (None, Some(e)) => Some(vec![e]),
                            _ => None,
                        };
                        if let Some(list) = list {
                            let vals: Vec<u32> = list.iter().map(|e| self.a.consts.get(&e.id).map(|c| cval_for(c, elem)).unwrap_or(0)).collect();
                            self.array_init(v, elem, &vals, it.name.span, inits);
                        }
                    }
                    if local && !array && !record && let Some(i) = init {
                        inits.push(S { st: St::Assign(Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() }, Ex::konst(i, nat(&ty).unwrap().0, nat(&ty).unwrap().1)), span: it.name.span });
                    }
                }
                SymKind::Alias { .. } => {
                    if let Some(AsClause::Designator(dd)) = &dim.as_clause
                        && let Some(p) = self.place_of(dd)
                    {
                        self.sym_alias.insert(sym, p);
                    }
                }
                _ => {}
            }
        }
        self.startup.append(&mut once);
    }

    /// The places an initialiser's values go to, in the order of its flat list (see sema's `init_leaves`):
    /// each as an offset from the start of the object and a type.
    fn init_leaves(&mut self, ty: &Ty, off: u32, out: &mut Vec<(u32, Ty)>) -> bool {
        match ty {
            Ty::Struct(sid) => {
                let Some(lay) = self.layout(*sid) else { return false };
                let SymKind::Struct { fields, .. } = self.a.symbols[*sid].kind.clone() else { return false };
                for (_, f) in fields.iter().zip(lay.iter()).filter(|(f, _)| !f.alias) {
                    if !self.init_leaves(&f.ty, off + f.off, out) {
                        return false;
                    }
                }
                true
            }
            Ty::Array(elem, n) => {
                let size = self.size_of(elem);
                (0..*n).all(|i| self.init_leaves(elem, off + i * size, out))
            }
            _ => {
                out.push((off, ty.clone()));
                true
            }
        }
    }

    /// Gives a freshly declared structure, or array of strings or structures, its initial values.
    /// Storage is zero already, so a zero is not stored.
    fn aggregate_init(&mut self, v: VarId, ty: &Ty, list: &[&'a Expr], span: Span, inits: &mut Vec<S>) {
        if list.is_empty() {
            return;
        }
        let mut leaves = Vec::new();
        if !self.init_leaves(ty, 0, &mut leaves) {
            return;
        }
        for ((off, lty), e) in leaves.into_iter().zip(list) {
            let dst = Place { base: Base::Var(v), off, bit: None, idx: None, dbit: None, ty: lty.clone() };
            if let Ty::Str(cap) = lty {
                self.str_assign(dst, cap, e, span, inits);
                continue;
            }
            let Some(c) = self.a.consts.get(&e.id) else { continue };
            let (w, sg) = nat(&lty).unwrap_or((8, false));
            let x = cval_for(c, &lty) & mask(w);
            if x != 0 {
                inits.push(S { st: St::Assign(dst, Ex::konst(x, w, sg)), span });
            }
        }
    }

    /// Gives a freshly declared array its initial values. Storage is zero already (start-up
    /// clears globals, entry clears locals), so a few non-zero values are stored one by one and
    /// a longer table is copied from program memory.
    fn array_init(&mut self, v: VarId, elem: &Ty, vals: &[u32], span: Span, inits: &mut Vec<S>) {
        let size = self.size_of(elem);
        let (w, sg) = nat(elem).unwrap_or((8, false));
        let nonzero = vals.iter().filter(|&&x| x & mask(w) != 0).count() as u32;
        if nonzero == 0 {
            return;
        }
        let ty = self.vars[v].ty.clone();
        if nonzero * size <= 8 {
            for (i, &x) in vals.iter().enumerate() {
                if x & mask(w) != 0 {
                    let dst = Place { base: Base::Var(v), off: i as u32 * size, bit: None, idx: None, dbit: None, ty: elem.clone() };
                    inits.push(S { st: St::Assign(dst, Ex::konst(x, w, sg)), span });
                }
            }
            return;
        }
        let f = self.new_flash(vals, size);
        let bytes = self.flash[f].bytes.len() as u32;
        let dst = Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
        let src = Place { base: Base::Flash(f), off: 0, bit: None, idx: None, dbit: None, ty };
        inits.push(S { st: St::Copy { dst, src, bytes }, span });
    }

    fn unsupported_sym(&mut self, sym: usize, what: &str) {
        self.unsupported.insert(sym, what.to_string());
    }

    // ---- routines ------------------------------------------------------------------------

    /// The function id of a routine, creating its frame variables on first use.
    fn func_of(&mut self, sym: usize, span: Span) -> Option<FuncId> {
        if let Some(fi) = self.sym_func.get(&sym) {
            return Some(fi.id);
        }
        let r = *self.routines.get(&sym)?;
        let (params_info, ret) = match &self.a.symbols[sym].kind {
            SymKind::Routine { params, ret, .. } => (params.clone(), ret.clone()),
            _ => return None,
        };
        let id = self.funcs.len();
        self.funcs.push(None);
        let ui = self.a.symbols[sym].unit;
        let asm = self.unique(format!("{}_{}", unit_prefix(self.proj, ui), sanitize(&r.name.name)));
        // The code generator names the routine's temporary area this; a local must not take it.
        self.asm_names.insert(format!("{asm}__TMP"));
        let saved = (self.cur_func, std::mem::take(&mut self.cur_asm));
        self.cur_func = Some(id);
        self.cur_asm = asm.clone();
        let mut params = Vec::new();
        let mut copies = Vec::new();
        let mut ok = true;
        for (p, info) in r.params.iter().zip(&params_info) {
            let pointee = match &info.ty {
                Ty::Array(e, _) => &**e,
                t => t,
            };
            let supported = match info.mode {
                ParamMode::ByVal => nat(&info.ty).is_some() || matches!(info.ty, Ty::Str(_) | Ty::Struct(_)),
                ParamMode::ByRef => matches!(pointee, Ty::Str(_) | Ty::Struct(_)) || (nat(pointee).is_some() && (!matches!(pointee, Ty::Bit) || matches!(info.ty, Ty::Array(..)))),
                ParamMode::ByRefConst => matches!(info.ty, Ty::Str(_) | Ty::Struct(_)) || (matches!(info.ty, Ty::Array(..)) && (nat(pointee).is_some() || matches!(pointee, Ty::Str(_) | Ty::Struct(_)))),
            };
            if !supported {
                self.unsupported(p.name.span, &format!("parameter `{}` ({})", p.name.name, if info.mode == ParamMode::ByVal { "non-scalar" } else { "this by-reference form" }));
                ok = false;
                continue;
            }
            if info.mode == ParamMode::ByVal && nat(&info.ty).is_none() {
                // A String or structure by value: the caller passes its address and the routine copies it into
                // its own object on entry (`lower_routine`), so the callee may change it and the caller's copy stays.
                let ptr = self.new_var(format!("{asm}__{}_P", sanitize(&p.name.name)), &format!("{}@", p.name.name), info.ty.clone(), VarKind::Param, None);
                self.vars[ptr].by_ref = true;
                self.vars[ptr].bytes = 2;
                let own = self.new_var(format!("{asm}__{}", sanitize(&p.name.name)), &p.name.name, info.ty.clone(), VarKind::Param, None);
                if let Some(&psym) = self.a.decl_syms.get(&p.name.span) {
                    self.sym_var.insert(psym, own);
                }
                copies.push((ptr, own));
                params.push((ptr, None));
                continue;
            }
            let v = self.new_var(format!("{asm}__{}", sanitize(&p.name.name)), &p.name.name, info.ty.clone(), VarKind::Param, None);
            if info.mode != ParamMode::ByVal {
                self.vars[v].by_ref = true;
                self.vars[v].bytes = 2;
            }
            if let Some(&psym) = self.a.decl_syms.get(&p.name.span) {
                self.sym_var.insert(psym, v);
            }
            let (w, s) = nat(&info.ty).unwrap_or((16, false));
            let default = p.default.as_ref().and_then(|e| self.a.consts.get(&e.id)).map(|c| Ex::konst(cval_for(c, &info.ty), w, s));
            params.push((v, default));
        }
        let mut out = None;
        let result = match &ret {
            Some(t) if nat(t).is_some() => Some(self.new_var(format!("{asm}__RESULT"), "Result", t.clone(), VarKind::Result, None)),
            // A structure or String comes back in the frame: the caller copies it out right after the call.
            Some(t @ (Ty::Struct(_) | Ty::Str(_))) => {
                let rv = self.new_var(format!("{asm}__RESULT"), "Result", t.clone(), VarKind::Result, None);
                if matches!(&self.a.symbols[sym].kind, SymKind::Routine { reentrant: true, .. }) {
                    // A recursive call puts the caller's frame back, `Result` included, before the caller can copy
                    // it out: the routine leaves a copy in an object that belongs to no frame.
                    let own = self.cur_func.take();
                    out = Some(self.new_var(format!("{asm}__OUT"), "(result)", t.clone(), VarKind::Hidden, None));
                    self.cur_func = own;
                }
                Some(rv)
            }
            Some(t) => {
                self.unsupported(span, &format!("a function returning {t}"));
                ok = false;
                None
            }
            None => None,
        };
        self.cur_func = saved.0;
        self.cur_asm = saved.1;
        let _ = ok;
        self.sym_func.insert(sym, FuncInfo { id, asm, params, result, out, copies });
        self.queue.push(sym);
        Some(id)
    }

    /// The function id of an event handler; its number is what an event variable holds.
    fn event_func(&mut self, sym: usize) -> Option<(FuncId, u32)> {
        let n = self.event_order.iter().position(|&s| s == sym);
        if let (Some(n), Some(fi)) = (n, self.sym_func.get(&sym)) {
            return Some((fi.id, n as u32 + 1));
        }
        let e = *self.event_decls.get(&sym)?;
        let sig = self.event_sig(sym);
        let id = self.funcs.len();
        self.funcs.push(None);
        let ui = self.a.symbols[sym].unit;
        let asm = self.unique(format!("{}_{}", unit_prefix(self.proj, ui), sanitize(&e.name.name)));
        self.asm_names.insert(format!("{asm}__TMP"));
        let saved = (self.cur_func, std::mem::take(&mut self.cur_asm));
        self.cur_func = Some(id);
        self.cur_asm = asm.clone();
        let mut params = Vec::new();
        for (p, ty) in e.params.iter().zip(&sig) {
            let v = self.new_var(format!("{asm}__{}", sanitize(&p.name.name)), &p.name.name, ty.clone(), VarKind::Param, None);
            if let Some(&psym) = self.a.decl_syms.get(&p.name.span) {
                self.sym_var.insert(psym, v);
            }
            params.push((v, None));
        }
        self.cur_func = saved.0;
        self.cur_asm = saved.1;
        self.sym_func.insert(sym, FuncInfo { id, asm, params, result: None, out: None, copies: Vec::new() });
        self.event_order.push(sym);
        self.queue.push(sym);
        Some((id, self.event_order.len() as u32))
    }

    /// The parameter types of an event type or handler.
    fn event_sig(&self, sym: usize) -> Vec<Ty> {
        match &self.a.symbols[sym].kind {
            SymKind::EventType { params } | SymKind::Event { params } => params.clone(),
            _ => Vec::new(),
        }
    }

    fn lower_event(&mut self, sym: usize, e: &'a EventDecl) {
        let (id, asm, params) = {
            let fi = &self.sym_func[&sym];
            (fi.id, fi.asm.clone(), fi.params.iter().map(|p| p.0).collect::<Vec<_>>())
        };
        let ui = self.a.symbols[sym].unit;
        let saved = (self.cur_func, std::mem::take(&mut self.cur_asm), std::mem::take(&mut self.labels), self.cur_result.take());
        self.cur_func = Some(id);
        self.cur_asm = asm.clone();
        let mut body = Vec::new();
        for d in &e.body.decls {
            self.decl_pre(d, ui, &mut body);
        }
        let mut rest = self.block(&e.body.stmts, ui);
        body.append(&mut rest);
        let mut entry = self.entry_clears(id, &body, e.name.span);
        entry.append(&mut body);
        let mut body = entry;
        body.push(S { st: St::Return, span: e.name.span });
        self.funcs[id] = Some(Func { asm, name: e.name.name.clone(), params, result: None, body, span: e.name.span, reg: false, ext: false, no_inline: false });
        self.cur_func = saved.0;
        self.cur_asm = saved.1;
        self.labels = saved.2;
        self.cur_result = saved.3;
    }

    /// The call of the handler held by an event variable, as a call of the shared dispatcher for
    /// its parameter list.
    fn event_call(&mut self, held: Place, args: &'a [Expr]) -> Option<(FuncId, Vec<(Place, Ex)>)> {
        let Ty::EventVar(t) = held.ty else { return None };
        let sig = self.event_sig(t);
        let k = match self.event_disp.iter().position(|d| d.sig == sig) {
            Some(k) => k,
            None => {
                let k = self.event_disp.len();
                let asm = if k == 0 { "__EVDISP".to_string() } else { format!("__EVDISP{k}") };
                let id = self.funcs.len();
                self.funcs.push(None);
                self.asm_names.insert(format!("{asm}__TMP"));
                let saved = self.cur_func.replace(id);
                let idv = self.new_var(format!("{asm}__ID"), "(event)", BYTE, VarKind::Param, None);
                let pvs = sig.iter().enumerate().map(|(j, ty)| self.new_var(format!("{asm}__P{j}"), "(event argument)", ty.clone(), VarKind::Param, None)).collect();
                self.cur_func = saved;
                self.event_disp.push(EvDisp { sig: sig.clone(), id, idv, pvs });
                k
            }
        };
        let (id, idv, pvs) = (self.event_disp[k].id, self.event_disp[k].idv, self.event_disp[k].pvs.clone());
        let var = |v: VarId, ty: Ty| Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty };
        let mut out = vec![(var(idv, BYTE), Ex::new(ExK::Load(held), 8, false))];
        for ((arg, ty), pv) in args.iter().zip(&sig).zip(pvs) {
            let ex = self.value_for(arg, ty)?;
            out.push((var(pv, ty.clone()), ex));
        }
        Some((id, out))
    }

    /// Fills each dispatcher once every referenced handler is known: it calls the one whose number
    /// the variable holds, and does nothing for 0 (no handler assigned).
    fn finish_event_dispatch(&mut self) {
        let sp = Span::default();
        for k in 0..self.event_disp.len() {
            let (sig, id, idv, pvs) = {
                let d = &self.event_disp[k];
                (d.sig.clone(), d.id, d.idv, d.pvs.clone())
            };
            let var = |v: VarId, ty: Ty| Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty };
            let mut arms = Vec::new();
            for (n, sym) in self.event_order.clone().into_iter().enumerate() {
                if self.event_sig(sym) != sig {
                    continue;
                }
                let (fid, hparams) = {
                    let fi = &self.sym_func[&sym];
                    (fi.id, fi.params.iter().map(|p| p.0).collect::<Vec<_>>())
                };
                let cond = Ex::boolean(ExK::Cmp(CmpKind::Eq, Box::new(Ex::new(ExK::Load(var(idv, BYTE)), 8, false)), Box::new(Ex::konst(n as u32 + 1, 8, false))));
                let mut cargs = Vec::new();
                for ((hp, ty), pv) in hparams.into_iter().zip(&sig).zip(&pvs) {
                    let (w, sg) = nat(ty).unwrap_or((8, false));
                    cargs.push((var(hp, ty.clone()), Ex::new(ExK::Load(var(*pv, ty.clone())), w, sg)));
                }
                arms.push((cond, vec![S { st: St::Call(fid, cargs), span: sp }]));
            }
            let mut body = Vec::new();
            if !arms.is_empty() {
                body.push(S { st: St::If(arms, vec![]), span: sp });
            }
            body.push(S { st: St::Return, span: sp });
            let name = if k == 0 { "__EVDISP".to_string() } else { format!("__EVDISP{k}") };
            let mut params = vec![idv];
            params.extend(pvs);
            self.funcs[id] = Some(Func { asm: name, name: "event".into(), params, result: None, body, span: sp, reg: false, ext: false, no_inline: false });
        }
    }

    /// The event handler a designator names (not calls), if it is one.
    fn handler_of(&self, d: &Designator) -> Option<usize> {
        let sym = match self.a.resolved.get(&d.id)? {
            Res::Sym(id) => *id,
            Res::Module(u) => {
                let Some(Part::Member(n)) = d.parts.first() else { return None };
                *self.unit_syms.get(&(*u, n.key()))?
            }
            _ => return None,
        };
        matches!(self.a.symbols[sym].kind, SymKind::Event { .. }).then_some(sym)
    }

    fn lower_routine(&mut self, sym: usize) {
        if let Some(&e) = self.event_decls.get(&sym) {
            return self.lower_event(sym, e);
        }
        let r = self.routines[&sym];
        let (id, asm, result, params, out, copies) = {
            let fi = &self.sym_func[&sym];
            (fi.id, fi.asm.clone(), fi.result, fi.params.iter().map(|p| p.0).collect::<Vec<_>>(), fi.out, fi.copies.clone())
        };
        let ui = self.a.symbols[sym].unit;
        let saved = (self.cur_func, std::mem::take(&mut self.cur_asm), std::mem::take(&mut self.labels), self.cur_result.take());
        let saved_out = self.cur_out.take();
        self.cur_func = Some(id);
        self.cur_asm = asm.clone();
        self.cur_result = result.map(|v| (v, r.name.key()));
        self.cur_out = result.zip(out);
        let mut body = Vec::new();
        // A `ByVal` String or structure is copied from the caller's object first thing.
        for &(ptr, own) in &copies {
            let ty = self.vars[own].ty.clone();
            let dst = Place { base: Base::Var(own), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
            let src = Place { base: Base::Ptr(ptr), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
            let st = match ty {
                Ty::Str(cap) => St::StrSet { dst, cap, parts: vec![StrSrc::Ram(src)], keep: false },
                _ => St::Copy { dst, src, bytes: self.vars[own].bytes },
            };
            body.push(S { st, span: r.name.span });
        }
        if r.ext {
            self.ext_funcs.push(id);
            let call = St::Asm(self.extern_thunk(r, &params, result));
            let sp = r.name.span;
            let intcon = if self.a.isr_calls_c { self.reg_place("INTCON", sp).or_else(|| self.reg_place("INTCON0", sp)) } else { None };
            match intcon {
                // A handler also calls C: nothing may interrupt a call into C (it would enter C again, and `basil_io`
                // and C's frames are shared), so interrupts are off from the first argument byte to the last result
                // byte, and back on only if they were on. The same code serves a handler, where they are already off.
                Some(intcon) => {
                    let saved = self.hidden_var(BYTE);
                    body.push(S { st: St::Assign(saved.clone(), Ex::new(ExK::Load(intcon), 8, false)), span: sp });
                    body.push(S { st: St::Int { level: Level::High, on: false }, span: sp });
                    body.push(S { st: call, span: sp });
                    let was_on = Ex::new(ExK::Bin(BinKind::And, Box::new(Ex::new(ExK::Load(saved), 8, false)), Box::new(Ex::konst(0x80, 8, false))), 8, false);
                    let cond = Ex::boolean(ExK::Cmp(CmpKind::Ne, Box::new(was_on), Box::new(Ex::konst(0, 8, false))));
                    body.push(S { st: St::If(vec![(cond, vec![S { st: St::Int { level: Level::High, on: true }, span: sp }])], Vec::new()), span: sp });
                }
                None => body.push(S { st: call, span: sp }),
            }
        }
        for d in &r.body.decls {
            self.decl_pre(d, ui, &mut body);
        }
        let mut rest = self.block(&r.body.stmts, ui);
        body.append(&mut rest);
        let reg = self.reg_routine(ui, &r.name.name, params.len(), result);
        // A register-call routine leaves its value in the registers and never uses its `Result`.
        let mut entry = if reg { Vec::new() } else { self.entry_clears(id, &body, r.name.span) };
        entry.append(&mut body);
        let mut body = entry;
        self.push_return(&mut body, r.name.span);
        self.funcs[id] = Some(Func { asm, name: r.name.name.clone(), params, result, body, span: r.name.span, reg, ext: r.ext, no_inline: matches!(self.a.symbols[sym].kind, SymKind::Routine { inlining: Inlining::NoInline, .. }) });
        self.cur_func = saved.0;
        self.cur_asm = saved.1;
        self.labels = saved.2;
        self.cur_result = saved.3;
        self.cur_out = saved_out;
    }

    /// How the parameter or result `v` crosses to C. A by-reference one is a pointer to the C type of its
    /// element (`const` for `ByRefConst`); a `String` points to `char` and a structure to `struct <its name>`.
    fn carg(&self, v: VarId, konst: bool) -> CArg {
        let var = &self.vars[v];
        if var.by_ref {
            let elem = match &var.ty {
                Ty::Array(e, _) => &**e,
                t => t,
            };
            let to = match elem {
                Ty::Str(_) => "char".to_string(),
                Ty::Struct(s) => format!("struct {}", self.a.symbols[*s].name),
                Ty::Float => "float".to_string(),
                t => CArg::Int(t.width().unwrap_or(8) / 8, nat(t).is_some_and(|x| x.1)).c_type(),
            };
            CArg::Ptr(if konst { format!("const {to}") } else { to })
        } else if var.ty == Ty::Float {
            CArg::Float
        } else {
            CArg::Int(var.bytes as u8, nat(&var.ty).is_some_and(|x| x.1))
        }
    }

    /// The routine C's wrapper for an `Export` calls (`_basil_x_<name>`, see `ExportSig`).
    fn export_thunk(&mut self, sym: usize) {
        let r = self.routines[&sym];
        let (rid, result, params) = {
            let fi = &self.sym_func[&sym];
            (fi.id, fi.result, fi.params.iter().map(|p| p.0).collect::<Vec<_>>())
        };
        let name = r.name.name.clone();
        if self.exports.iter().any(|e| e.name == name) || self.externs.iter().any(|e| e.name == name) {
            self.diags.error("E-EXPORT", r.name.span, format!("`{name}` is exported or declared Extern twice, but C has one function of that name"));
            self.failed = true;
            return;
        }
        let mut sig = ExportSig { name: name.clone(), func: rid, thunk: self.funcs.len(), entry: String::new(), params: Vec::new(), ret: None };
        if self.is_dspic() {
            return self.export_thunk_dspic(r, rid, result, &params, sig);
        }
        let (mut before, mut after) = (Vec::new(), Vec::new());
        let mut at = 0;
        for (i, &p) in params.iter().enumerate() {
            let k = self.carg(p, r.params[i].mode == ParamMode::ByRefConst);
            let dst = self.vars[p].asm.clone();
            for b in 0..u32::from(k.bytes()) {
                before.push(format!("    movff _basil_io+{}, {dst}+{b}", at + b));
            }
            at += u32::from(k.bytes());
            sig.params.push(k);
        }
        if let Some(rv) = result {
            let k = self.carg(rv, false);
            let src = self.vars[rv].asm.clone();
            for b in 0..u32::from(k.bytes()) {
                after.push(format!("    movff {src}+{b}, _basil_io+{b}"));
            }
            sig.ret = Some(k);
        }
        let asm = self.unique(format!("_basil_x_{name}"));
        self.asm_names.insert(format!("{asm}__TMP"));
        let span = r.name.span;
        let mut body = Vec::new();
        if !before.is_empty() {
            body.push(S { st: St::Asm(before), span });
        }
        body.push(S { st: St::Call(rid, Vec::new()), span });
        if !after.is_empty() {
            body.push(S { st: St::Asm(after), span });
        }
        body.push(S { st: St::Return, span });
        sig.entry = asm.trim_start_matches('_').to_string();
        self.funcs.push(Some(Func { asm, name: format!("{name} (from C)"), params: Vec::new(), result: None, body, span, reg: false, ext: false, no_inline: false }));
        self.exports.push(sig);
    }

    /// The body of an `Extern` routine: copies the arguments into `basil_io`, a byte array of the C
    /// stub, calls the stub's `basil_w_<name>` (which passes them to the C function the way XC8's own
    /// code generator wants, whatever the optimisation level) and copies the result back out of it.
    /// The stub is `driver.rs::c_stub`.
    fn extern_thunk(&mut self, r: &Routine, params: &[VarId], result: Option<VarId>) -> Vec<String> {
        let c = &r.name.name;
        let mut lines = Vec::new();
        let mut at = 0;
        let mut esig = ExternSig { name: c.clone(), params: Vec::new(), ret: None };
        if self.is_dspic() {
            return self.extern_thunk_dspic(r, params, result, esig);
        }
        for (i, &p) in params.iter().enumerate() {
            let k = self.carg(p, r.params[i].mode == ParamMode::ByRefConst);
            esig.params.push(k.clone());
            let src = self.vars[p].asm.clone();
            // A by-reference array's length word, after the address, stays behind.
            for i in 0..u32::from(k.bytes()) {
                lines.push(format!("    movff {src}+{i}, _basil_io+{}", at + i));
            }
            at += u32::from(k.bytes());
        }
        lines.push(format!("    call _basil_w_{c}"));
        if let Some(rv) = result {
            let k = self.carg(rv, false);
            esig.ret = Some(k.clone());
            let dst = self.vars[rv].asm.clone();
            for i in 0..u32::from(k.bytes()) {
                lines.push(format!("    movff _basil_io+{i}, {dst}+{i}"));
            }
        }
        match self.externs.iter().find(|e| e.name == esig.name) {
            None => self.externs.push(esig),
            Some(e) if e.params != esig.params || e.ret != esig.ret => {
                self.diags.error("E-EXTERN", r.name.span, format!("`{c}` is declared Extern twice with different parameter or result types, but C has one function of that name"));
                self.failed = true;
            }
            Some(_) => {}
        }
        lines
    }

    fn is_dspic(&self) -> bool {
        self.a.device.as_ref().is_some_and(|d| d.device.family == "dspic33")
    }

    /// Where the XC-DSC C compiler passes each argument (MPLAB XC-DSC C Compiler User Guide 14.7.1): in the first free `W0` to
    /// `W7` that is suitably aligned, a 32-bit value in an even pair; an argument that finds no room goes on the stack (`None`).
    /// A later argument can still take a register that an earlier one skipped.
    fn dspic_abi(args: &[CArg]) -> Vec<Option<u8>> {
        let mut used = [false; 8];
        args.iter()
            .map(|k| {
                let words = if k.bytes() > 2 { 2 } else { 1 };
                let at = (0..=8 - words).find(|&n| n % words == 0 && (0..words).all(|j| !used[n + j]))?;
                (0..words).for_each(|j| used[at + j] = true);
                Some(at as u8)
            })
            .collect()
    }

    /// A parameter or result C cannot take on the dsPIC33: none is 3 bytes wide.
    fn dspic_carg(&mut self, v: VarId, konst: bool, span: Span) -> Option<CArg> {
        let k = self.carg(v, konst);
        if k.bytes() == 3 {
            self.diags.error("E-EXTERN", span, "a 24-bit value cannot cross to C on the dsPIC33 (use a 16 or 32-bit integer)");
            self.failed = true;
            return None;
        }
        Some(k)
    }

    /// The body of an `Extern` routine on the dsPIC33: the arguments go into the registers (or onto the stack) the way the C
    /// compiler wants them, the C function is called by name, and the result comes back in `W0` or `W1:W0`. `@`-lines are
    /// expanded by the code generator (`codegen33::pseudo`), which knows where each variable is.
    fn extern_thunk_dspic(&mut self, r: &Routine, params: &[VarId], result: Option<VarId>, mut esig: ExternSig) -> Vec<String> {
        let c = r.name.name.clone();
        let span = r.name.span;
        let mut cargs = Vec::new();
        for (i, &p) in params.iter().enumerate() {
            let Some(k) = self.dspic_carg(p, r.params[i].mode == ParamMode::ByRefConst, span) else { return Vec::new() };
            cargs.push(k);
        }
        let ret = match result {
            Some(rv) => match self.dspic_carg(rv, false, span) {
                Some(k) => Some(k),
                None => return Vec::new(),
            },
            None => None,
        };
        let locs = Self::dspic_abi(&cargs);
        let mut lines = Vec::new();
        // Stack arguments first (the last one first, the low word of each lowest), while every register is free.
        let mut pushed = 0;
        for i in (0..params.len()).rev() {
            if locs[i].is_none() {
                let n = cargs[i].bytes();
                lines.push(format!("@push {},{n}", self.vars[params[i]].asm));
                pushed += if n > 2 { 4 } else { 2 };
            }
        }
        for (i, &p) in params.iter().enumerate() {
            if let Some(reg) = locs[i] {
                let (n, signed) = match &cargs[i] {
                    CArg::Int(n, s) => (*n, *s),
                    k => (k.bytes(), false),
                };
                lines.push(format!("@{} {},{n},{reg}", if signed && n == 1 { "lds" } else { "ldz" }, self.vars[p].asm));
            }
        }
        lines.push(format!("call _{c}"));
        if pushed > 0 {
            lines.push(format!("sub #{pushed},W15"));
        }
        if let (Some(rv), Some(k)) = (result, &ret) {
            lines.push(format!("@st {},{},0", self.vars[rv].asm, k.bytes()));
        }
        esig.params = cargs;
        esig.ret = ret;
        match self.externs.iter().find(|e| e.name == esig.name) {
            None => self.externs.push(esig),
            Some(e) if e.params != esig.params || e.ret != esig.ret => {
                self.diags.error("E-EXTERN", span, format!("`{c}` is declared Extern twice with different parameter or result types, but C has one function of that name"));
                self.failed = true;
            }
            Some(_) => {}
        }
        lines
    }

    /// An `Export` on the dsPIC33: the routine C calls is a thunk named like the Basic routine (C symbol `_Name`). It takes the
    /// arguments from `W0..W7` and the stack, calls the routine and returns the result in `W0` or `W1:W0`. It keeps `W8` and `W9`
    /// (callee saved in C) when the program uses them.
    fn export_thunk_dspic(&mut self, r: &Routine, rid: FuncId, result: Option<VarId>, params: &[VarId], mut sig: ExportSig) {
        let name = r.name.name.clone();
        let span = r.name.span;
        let mut cargs = Vec::new();
        for (i, &p) in params.iter().enumerate() {
            let Some(k) = self.dspic_carg(p, r.params[i].mode == ParamMode::ByRefConst, span) else { return };
            cargs.push(k);
        }
        let ret = match result {
            Some(rv) => match self.dspic_carg(rv, false, span) {
                Some(k) => Some(k),
                None => return,
            },
            None => None,
        };
        let locs = Self::dspic_abi(&cargs);
        let mut before = Vec::new();
        // Registers in ascending order, then the stack (the first stack argument is the nearest to the return address, 4 bytes below `W15`).
        for (i, &p) in params.iter().enumerate() {
            if let Some(reg) = locs[i] {
                before.push(format!("@st {},{},{reg}", self.vars[p].asm, cargs[i].bytes()));
            }
        }
        let mut below = 4;
        for (i, &p) in params.iter().enumerate() {
            if locs[i].is_none() {
                let n = cargs[i].bytes();
                let words = if n > 2 { 2 } else { 1 };
                below += 2 * words;
                before.push(format!("mov [W15-{below}],W0"));
                if words == 2 {
                    before.push(format!("mov [W15-{}],W1", below - 2));
                }
                before.push(format!("@st {},{n},0", self.vars[p].asm));
            }
        }
        let mut after = Vec::new();
        if let (Some(rv), Some(k)) = (result, &ret) {
            after.push(format!("@ldz {},{},0", self.vars[rv].asm, k.bytes()));
        }
        // `Name` is the symbol C links against; the program must not have used the name for something else.
        let asm = format!("_{name}");
        if !self.asm_names.insert(asm.clone()) {
            self.diags.error("E-EXPORT", span, format!("the C name `_{name}` of this Export is already used by the program"));
            self.failed = true;
            return;
        }
        self.asm_names.insert(format!("{asm}__TMP"));
        let mut body = Vec::new();
        if !before.is_empty() {
            body.push(S { st: St::Asm(before), span });
        }
        body.push(S { st: St::Asm(vec!["@savew8".into()]), span });
        body.push(S { st: St::Call(rid, Vec::new()), span });
        if !after.is_empty() {
            body.push(S { st: St::Asm(after), span });
        }
        body.push(S { st: St::Asm(vec!["@restorew8".into()]), span });
        body.push(S { st: St::Return, span });
        sig.entry = asm.trim_start_matches('_').to_string();
        sig.params = cargs;
        sig.ret = ret;
        self.funcs.push(Some(Func { asm, name: format!("{name} (from C)"), params: Vec::new(), result: None, body, span, reg: false, ext: false, no_inline: false }));
        self.exports.push(sig);
    }

    /// Statements that zero the routine's locals and `Result` on entry. Frames are overlaid, so
    /// storage holds whatever another routine left there; a variable is zero at every entry
    /// unless the body provably writes it first (LANGUAGE.md §4).
    fn entry_clears(&self, id: FuncId, body: &[S], span: Span) -> Vec<S> {
        let mut out = Vec::new();
        for (v, var) in self.vars.iter().enumerate() {
            if var.owner != Some(id) || !matches!(var.kind, VarKind::Local | VarKind::Result) {
                continue;
            }
            let ty = var.ty.clone();
            let scalar = nat(&ty).is_some();
            let after_exit = var.kind != VarKind::Local;
            if scalar && !var.volatile && !crate::ir::may_read_unset(body, v, var.bytes, after_exit) {
                continue;
            }
            if matches!(ty, Ty::Str(_)) && written_first(body, v, after_exit) {
                continue;
            }
            // A routine whose own `Asm` block stores into its `Result` sets it itself.
            if var.kind == VarKind::Result && body.iter().any(|s| matches!(&s.st, St::Asm(ls) if ls.iter().any(|l| l.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).any(|t| t == var.asm)))) {
                continue;
            }
            if var.kind == VarKind::Local && !mentions(body, v) {
                continue;
            }
            let place = |off: u32, ty: Ty| Place { base: Base::Var(v), off, bit: None, idx: None, dbit: None, ty };
            if scalar {
                out.push(S { st: St::Clear(place(0, ty)), span });
            } else if matches!(ty, Ty::Str(_)) {
                // The text is empty once its first byte is Null.
                out.push(S { st: St::Assign(place(0, Ty::Char), Ex::konst(0, 8, false)), span });
            } else {
                let mut off = 0;
                while off < var.bytes {
                    let n = (var.bytes - off).min(255);
                    out.push(S { st: St::ClearMem(place(off, ty.clone()), n), span });
                    off += n;
                }
            }
        }
        out
    }

    // ---- places --------------------------------------------------------------------------

    fn var_place(&mut self, sym: usize, span: Span) -> Option<Place> {
        if let Some(&v) = self.sym_var.get(&sym) {
            if self.vars[v].by_ref {
                return Some(Place { base: Base::Ptr(v), off: 0, bit: None, idx: None, dbit: None, ty: self.vars[v].ty.clone() });
            }
            return Some(Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: self.vars[v].ty.clone() });
        }
        if let Some(p) = self.sym_alias.get(&sym) {
            return Some(p.clone());
        }
        if let SymKind::ConstArray { elem, vals } = self.a.symbols[sym].kind.clone() {
            if nat(&elem).is_none() {
                self.unsupported(span, &format!("a constant array of {elem}"));
                return None;
            }
            let f = match self.sym_flash.get(&sym) {
                Some(&f) => f,
                None => {
                    let size = self.size_of(&elem);
                    let words: Vec<u32> = vals.iter().map(|c| cval_for(c, &elem)).collect();
                    let f = self.new_flash(&words, size);
                    self.sym_flash.insert(sym, f);
                    f
                }
            };
            return Some(Place { base: Base::Flash(f), off: 0, bit: None, idx: None, dbit: None, ty: Ty::Array(Box::new(elem), vals.len() as u32) });
        }
        let name = self.a.symbols[sym].name.clone();
        match self.unsupported.get(&sym).cloned() {
            Some(what) => self.unsupported(span, &format!("`{name}` ({what})")),
            None => self.unsupported(span, &format!("`{name}`")),
        }
        None
    }

    fn reg_place(&mut self, name: &str, span: Span) -> Option<Place> {
        let dev = self.a.device.as_ref()?;
        if let Some(s) = dev.find_sfr(name) {
            // The dsPIC33's registers are 16 bits wide.
            let wide = dev.device.family == "dspic33" && s.width == 16;
            if s.width > 8 && !wide {
                self.unsupported(span, &format!("the {}-bit register `{}`", s.width, s.name));
                return None;
            }
            return Some(Place { base: Base::Abs { addr: s.addr, name: s.name.clone() }, off: 0, bit: None, idx: None, dbit: None, ty: if wide { WORD } else { BYTE } });
        }
        if let Some(j) = dev.joined.iter().find(|j| j.name.eq_ignore_ascii_case(name)) {
            let ty = match j.bytes {
                1 => BYTE,
                2 => WORD,
                4 => LONGWORD,
                n => {
                    self.unsupported(span, &format!("the {n}-byte register `{}`", j.name));
                    return None;
                }
            };
            return Some(Place { base: Base::Abs { addr: j.addr, name: j.name.clone() }, off: 0, bit: None, idx: None, dbit: None, ty });
        }
        None
    }

    /// The place a designator names, or None after reporting why not. Elements picked by a
    /// run-time index are only accepted by `place_idx_of`.
    pub fn place_of(&mut self, d: &'a Designator) -> Option<Place> {
        let p = self.place_idx_of(d)?;
        if p.indirect() {
            self.unsupported(d.span, "an array element or ByRef parameter here");
            return None;
        }
        Some(p)
    }

    /// The place `d` names, a `Bits(n)` field refused: only `place_idx_any` hands one out, to the
    /// few paths that read or change it as a shifted and masked part of its byte. Everywhere else
    /// (a `ByRef` argument, `AddressOf`, a loop variable, a string target ...) the place would be
    /// taken for the whole byte.
    pub fn place_idx_of(&mut self, d: &'a Designator) -> Option<Place> {
        let p = self.place_idx_any(d)?;
        if matches!(p.ty, Ty::BitField { .. }) {
            self.unsupported(d.span, &format!("the bit-field `{}` here (it can be read, assigned, and used with Inc, Dec and Clear)", d.head.name));
            return None;
        }
        Some(p)
    }

    pub fn place_idx_any(&mut self, d: &'a Designator) -> Option<Place> {
        let before = self.diags.error_count();
        let p = self.place_inner(d);
        if p.is_none() && self.diags.error_count() == before {
            self.unsupported(d.span, &format!("`{}` here", d.head.name));
        }
        p
    }

    fn place_inner(&mut self, d: &'a Designator) -> Option<Place> {
        self.place_inner_parts(d, &d.parts)
    }

    fn place_inner_parts(&mut self, d: &'a Designator, parts: &'a [Part]) -> Option<Place> {
        let mut i = 0;
        let place = match self.a.resolved.get(&d.id).cloned() {
            Some(Res::Sym(id)) => {
                // `Module.Name`: sema resolves it to the symbol itself and leaves the member name in `parts`.
                if let Some(Part::Member(n)) = parts.first()
                    && d.head.key() != self.a.symbols[id].name.to_ascii_lowercase()
                    && n.key() == self.a.symbols[id].name.to_ascii_lowercase()
                {
                    i = 1;
                }
                self.var_place(id, d.head.span)?
            }
            Some(Res::Register(name)) => self.reg_place(&name, d.head.span)?,
            Some(Res::Module(u)) => {
                let Some(Part::Member(n)) = d.parts.first() else { return None };
                let id = *self.unit_syms.get(&(u, n.key()))?;
                i = 1;
                self.var_place(id, n.span)?
            }
            Some(Res::Intrinsic(_)) => {
                self.unsupported(d.span, "this use of an intrinsic");
                return None;
            }
            None => {
                // `Result`, or the function's own name used as its result.
                let (v, key) = self.cur_result.clone()?;
                if d.head.key() != "result" && d.head.key() != key {
                    self.unsupported(d.span, &format!("`{}`", d.head.name));
                    return None;
                }
                Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: self.vars[v].ty.clone() }
            }
        };
        self.apply_parts(place, parts, i, d.span)
    }

    /// Follows `parts[i..]` (members, bit numbers, indices) from `place`.
    fn apply_parts(&mut self, mut place: Place, parts: &'a [Part], mut i: usize, _span: Span) -> Option<Place> {
        while i < parts.len() {
            if let Ty::BitField { shift, width } = place.ty {
                if let Part::BitIndex(n, sp) = &parts[i] {
                    // A bit of the field, counted from the field's own bit 0, not the byte's.
                    if *n >= width as u64 {
                        self.unsupported(*sp, &format!("bit {n} of a {width}-bit field"));
                        return None;
                    }
                    let abs = shift + *n as u8;
                    place.off += u32::from(abs / 8);
                    place.bit = Some(abs % 8);
                    place.ty = Ty::Bit;
                    i += 1;
                    continue;
                }
                // Any other modifier (`.Byte0`, `.AsWord` ...) works on the byte or word that holds the field.
                place.ty = bf_ty(shift, width);
            }
            match &parts[i] {
                Part::BitIndex(n, _) => {
                    place.off += (*n / 8) as u32;
                    place.bit = Some((*n % 8) as u8);
                    place.ty = Ty::Bit;
                }
                Part::Member(n) => {
                    let key = n.key();
                    if let Ty::Struct(sid) = place.ty {
                        let Some(lay) = self.layout(sid) else {
                            self.unsupported(n.span, &format!("the structure layout needed for `{}`", n.name));
                            return None;
                        };
                        let Some(f) = lay.iter().find(|f| f.name == key) else {
                            self.unsupported(n.span, &format!("the member `{}`", n.name));
                            return None;
                        };
                        place.off += f.off;
                        place.ty = f.ty.clone();
                        if f.bit.is_some() {
                            place.bit = f.bit;
                        }
                        i += 1;
                        continue;
                    }
                    // A named bit field of a device register.
                    if let Base::Abs { name, .. } = &place.base
                        && place.off == 0
                        && place.bit.is_none()
                        && let Some(s) = self.a.device.as_ref().and_then(|dv| dv.find_sfr(name))
                        && let Some(f) = s.fields.iter().chain(s.legacy.iter()).find(|f| f.name.eq_ignore_ascii_case(&key))
                    {
                        if f.width != 1 {
                            // A field inside one byte of the register is read and written like a structure's `Bits(n)`.
                            if u32::from(f.pos % 8) + u32::from(f.width) <= 8 {
                                place.off += u32::from(f.pos / 8);
                                place.ty = Ty::BitField { shift: f.pos % 8, width: f.width };
                            } else if u32::from(f.pos % 16) + u32::from(f.width) <= 16 {
                                // Wider than a byte or across two bytes: the field of the register's 16-bit word.
                                place.off += u32::from(f.pos / 16) * 2;
                                place.ty = Ty::BitField { shift: f.pos % 16, width: f.width };
                            } else {
                                self.unsupported(n.span, &format!("the field `{}`, which crosses a word boundary of its register (use the register itself)", n.name));
                                return None;
                            }
                            i += 1;
                            continue;
                        }
                        place.bit = Some(f.pos);
                        place.ty = Ty::Bit;
                        i += 1;
                        continue;
                    }
                    if let Some(num) = key.strip_prefix("byte").and_then(|s| s.parse::<u32>().ok()) {
                        place.off += num;
                        place.ty = BYTE;
                    } else if let Some(num) = key.strip_prefix("word").and_then(|s| s.parse::<u32>().ok()) {
                        place.off += num * 2;
                        place.ty = WORD;
                    } else {
                        match key.as_str() {
                            "bytes" | "words" | "bits" | "booleans" => {
                                let Some(Part::Args(args, _)) = parts.get(i + 1) else { return None };
                                let Some(CVal::Int(c)) = args.first().and_then(|e| self.a.consts.get(&e.id)) else { return None };
                                let c = *c as u32;
                                i += 1;
                                match key.as_str() {
                                    "bytes" => {
                                        place.off += c;
                                        place.ty = BYTE;
                                    }
                                    "words" => {
                                        place.off += c * 2;
                                        place.ty = WORD;
                                    }
                                    _ => {
                                        place.off += c / 8;
                                        place.bit = Some((c % 8) as u8);
                                        place.ty = if key == "bits" { Ty::Bit } else { Ty::Bool };
                                    }
                                }
                            }
                            "asbyte" => place.ty = BYTE,
                            "asshortint" => place.ty = SHORTINT,
                            "asword" => place.ty = WORD,
                            "asinteger" => place.ty = INTEGER,
                            "aslongword" => place.ty = LONGWORD,
                            "aslongint" => place.ty = LONGINT,
                            _ => {
                                self.unsupported(n.span, &format!("the member `{}`", n.name));
                                return None;
                            }
                        }
                    }
                }
                Part::Args(args, sp) => {
                    // A string is indexed like an array of Char with room for the Null.
                    let (elem, n) = match place.ty.clone() {
                        Ty::Array(elem, n) => (elem, n),
                        Ty::Str(n) => (Box::new(Ty::Char), n + 1),
                        _ => {
                            self.unsupported(*sp, "indexing this");
                            return None;
                        }
                    };
                    let md = self.a.md_index.get(sp).cloned();
                    if place.bit.is_some() || (args.len() != 1 && md.is_none()) {
                        self.unsupported(*sp, "this array access");
                        return None;
                    }
                    if md.is_none()
                        && let Base::Var(v) = place.base
                        && self.packed.contains(&v)
                        && place.off == 0
                        && place.idx.is_none()
                        && matches!(*elem, Ty::Bit | Ty::Bool)
                    {
                        place = self.packed_element(place, &elem, n, &args[0])?;
                        i += 1;
                        continue;
                    }
                    let size = self.size_of(&elem);
                    // One index, or one per dimension of a multi-dimensional array: each steps
                    // over `stride` elements, the product of the dimensions after it.
                    let dims = md.unwrap_or_else(|| vec![n]);
                    for (k, arg) in args.iter().enumerate() {
                        let step = size * dims[k + 1..].iter().product::<u32>();
                        // A `ByRef` array parameter has no length in its type: it travels with the address.
                        let len_of = match place.base {
                            Base::Ptr(v) if dims[k] == 0 && args.len() == 1 && place.off == 0 && place.idx.is_none() => Some(v),
                            _ => None,
                        };
                        // A constant index into one is only known at run time to be inside, so it is clamped like a variable.
                        let konst = self.a.consts.get(&arg.id).cloned().filter(|_| !(self.a.options.bounds_check && len_of.is_some()));
                        if let Some(CVal::Int(c)) = konst.as_ref() {
                            if *c < 0 || (dims[k] > 0 && *c >= dims[k] as i128) {
                                self.err("E-BOUNDS", arg.span, format!("index {c} is outside the array (0 to {})", dims[k].saturating_sub(1)));
                                return None;
                            }
                            place.off += *c as u32 * step;
                        } else {
                            let ix = self.expr(arg)?;
                            let ix = self.bounds_clamp(ix, dims[k], len_of);
                            let off = match step {
                                1 => ix,
                                s if s.is_power_of_two() => Ex::new(ExK::Bin(BinKind::Shl, Box::new(ix), Box::new(Ex::konst(s.trailing_zeros(), 8, false))), 16, false),
                                s => Ex::new(ExK::Bin(BinKind::Mul, Box::new(ix), Box::new(Ex::konst(s, 16, false))), 16, false),
                            };
                            // A second run-time index (a field array of an array element) adds up.
                            place.idx = Some(Box::new(match place.idx.take() {
                                Some(prev) => Ex::new(ExK::Bin(BinKind::Add, prev, Box::new(off)), 16, false),
                                None => off,
                            }));
                        }
                    }
                    place.ty = *elem;
                }
            }
            i += 1;
        }
        Some(place)
    }

    // ---- expressions ---------------------------------------------------------------------

    fn const_ex(&mut self, e: &Expr, c: &CVal) -> Option<Ex> {
        let ty = self.a.types.get(&e.id).cloned().unwrap_or(BYTE);
        let (w, s) = match nat(&ty) {
            Some(x) => x,
            None => match c {
                // A one-character string constant is a Char.
                CVal::Str(st) if st.len() == 1 => (8, false),
                _ => {
                    self.unsupported(e.span, &format!("a constant of type {ty}"));
                    return None;
                }
            },
        };
        let v = match c {
            CVal::Float(_) | CVal::Int(_) if ty == Ty::Float => cval_for(c, &ty),
            CVal::Int(i) => *i as u32,
            CVal::Bool(b) => *b as u32,
            CVal::Str(st) if st.len() == 1 => st.as_bytes()[0] as u32,
            _ => {
                self.unsupported(e.span, "this constant");
                return None;
            }
        };
        Some(Ex::konst(v, w, s))
    }

    /// Applies the evaluation width the semantic pass chose for the node.
    fn widen(&self, e: &Expr, ex: Ex) -> Ex {
        match self.a.widths.get(&e.id) {
            Some(&w) if w > ex.w => {
                let sg = ex.signed;
                conv(ex, w, sg)
            }
            _ => ex,
        }
    }

    /// A constant whose folded value is wrong at its evaluation width: an integer `Not` folded at the type's width
    /// (`Not 0` is 255 as a Byte) and evaluated wider (`w = Not 0` is $FFFF). It is lowered as an expression instead.
    fn const_needs_width(&self, e: &Expr) -> bool {
        let wider = |e: &Expr| match (self.a.widths.get(&e.id), self.a.types.get(&e.id).and_then(nat)) {
            (Some(&w), Some((nw, _))) => w > nw,
            _ => false,
        };
        match &e.kind {
            ExprKind::Unary(UnOp::Not, x) => (matches!(self.a.types.get(&e.id), Some(Ty::Int(..))) && wider(e)) || self.const_needs_width(x),
            ExprKind::Unary(UnOp::Neg | UnOp::Plus, x) => self.const_needs_width(x),
            // As sema's `has_int_not`: a shift count is not evaluated at the shifted value's width.
            ExprKind::Binary(op, l, r) if !op.is_relational() => self.const_needs_width(l) || (!matches!(op, BinOp::Shl | BinOp::Shr) && self.const_needs_width(r)),
            _ => false,
        }
    }

    pub fn expr(&mut self, e: &'a Expr) -> Option<Ex> {
        if let Some(c) = self.a.consts.get(&e.id) {
            if !self.const_needs_width(e) {
                let ex = self.const_ex(e, c)?;
                return Some(self.widen(e, ex));
            }
            // Worked out at its evaluation width; still a constant, also at -O0.
            let mut ex = self.expr_tree(e)?;
            crate::opt::fold_ex(&mut ex);
            return Some(ex);
        }
        self.expr_tree(e)
    }

    /// `expr` for a node that is not taken as its folded constant.
    fn expr_tree(&mut self, e: &'a Expr) -> Option<Ex> {
        let ty = self.a.types.get(&e.id).cloned().unwrap_or(BYTE);
        let Some((nw, ns)) = nat(&ty) else {
            self.unsupported(e.span, &format!("an expression of type {ty}"));
            return None;
        };
        let w = self.a.widths.get(&e.id).copied().unwrap_or(nw).max(nw);
        match &e.kind {
            ExprKind::Designator(d) => {
                let ex = self.designator_value(d, e)?;
                Some(self.widen(e, ex))
            }
            ExprKind::Unary(UnOp::AddressOf, x) => self.address_value(x),
            ExprKind::Unary(op, x) => {
                let xv = self.expr(x)?;
                if ty == Ty::Float {
                    return match op {
                        UnOp::Plus => Some(xv),
                        // Flip the sign bit.
                        UnOp::Neg => Some(Ex::new(ExK::Bin(BinKind::Xor, Box::new(xv), Box::new(Ex::konst(0x8000_0000, 32, false))), 32, false)),
                        _ => {
                            self.unsupported(e.span, "this operator on a Float");
                            None
                        }
                    };
                }
                let ex = match op {
                    UnOp::Plus => conv(xv, w, ns),
                    UnOp::Neg => Ex::new(ExK::Neg(Box::new(conv(xv, w, ns))), w, ns),
                    UnOp::Not => match ty {
                        Ty::Bool => Ex::boolean(ExK::NotB(Box::new(xv))),
                        Ty::Bit => Ex::new(ExK::Bin(BinKind::Xor, Box::new(xv), Box::new(Ex::konst(1, 8, false))), 8, false),
                        _ => Ex::new(ExK::Com(Box::new(conv(xv, w, ns))), w, ns),
                    },
                    UnOp::AddressOf => unreachable!(),
                };
                Some(ex)
            }
            ExprKind::Binary(op, l, r) => {
                if matches!(op, BinOp::Eq | BinOp::Ne) && matches!(self.a.types.get(&l.id), Some(Ty::Str(_))) && matches!(self.a.types.get(&r.id), Some(Ty::Str(_))) {
                    return self.str_compare(*op, l, r, e);
                }
                if matches!(self.a.types.get(&l.id), Some(Ty::Float)) || matches!(self.a.types.get(&r.id), Some(Ty::Float)) {
                    return self.float_binary(*op, l, r, e);
                }
                let lv = self.expr(l)?;
                let before = self.pre.len();
                let rv = self.expr(r)?;
                if self.pre.len() > before && matches!(op, BinOp::And | BinOp::Or) && ty == Ty::Bool {
                    // The right side's statements run only when the left does not decide the result.
                    let right = self.pre.split_off(before);
                    let h = self.hidden_var(Ty::Bool);
                    let load = || Ex::boolean(ExK::Load(h.clone()));
                    Self::push(&mut self.pre, St::Assign(h.clone(), lv), e.span);
                    let go = if *op == BinOp::And { load() } else { Ex::boolean(ExK::NotB(Box::new(load()))) };
                    let mut then = right;
                    Self::push(&mut then, St::Assign(h.clone(), rv), e.span);
                    Self::push(&mut self.pre, St::If(vec![(go, then)], vec![]), e.span);
                    return Some(load());
                }
                self.binary(*op, lv, rv, &ty, w, ns, e)
            }
            _ => {
                self.unsupported(e.span, "this expression");
                None
            }
        }
    }

    // ---- Float ---------------------------------------------------------------------------

    /// Whether the routine `name` of unit `ui` is one of the FloatLib routines that take their operands in
    /// `__A`/`__B` (`Func::reg`): one or two 32-bit parameters by value, and a result of at most four bytes.
    fn reg_routine(&self, ui: usize, name: &str, nparams: usize, result: Option<VarId>) -> bool {
        const REG: [&str; 11] = ["fadd", "fmul", "fdiv", "cmp", "fsign", "fscale", "ffromlong", "ffromulong", "ffrombyte", "ffromword", "ftolong"];
        self.proj.units[ui].path.file_stem().is_some_and(|f| f == "floatlib") && REG.contains(&name.to_ascii_lowercase().as_str()) && (1..=2).contains(&nparams) && result.is_some()
    }

    /// A call of the FloatLib routine `name` on 32-bit operands.
    fn flt_call(&mut self, name: &str, args: Vec<Ex>, span: Span) -> Option<Ex> {
        if self.in_isr {
            // The FloatLib routines keep their working storage in static frames, which a handler
            // would overwrite while the main program is inside the same routine.
            self.err("E-ISR-CALL", span, "Float arithmetic, comparison or conversion inside an interrupt handler would share the Float routines' frames with the main program; do it in a routine and call that inside Save(…) … Restore (LANGUAGE.md §8)");
            return None;
        }
        let unit = self.proj.units.iter().position(|u| u.path.file_stem().is_some_and(|f| f == "floatlib"));
        let sym = unit.and_then(|u| self.unit_syms.get(&(u, name.to_ascii_lowercase())).copied());
        let Some(sym) = sym else {
            self.err("E-BACKEND", span, "Float needs the FloatLib module (lib/floatlib.bas), which was not found in the library folders");
            return None;
        };
        let id = self.func_of(sym, span)?;
        self.flt_funcs.insert(id);
        let params = self.sym_func[&sym].params.clone();
        let result = self.sym_func[&sym].result;
        let (w, s) = result.and_then(|r| nat(&self.vars[r].ty)).unwrap_or((8, false));
        let mut out = Vec::new();
        for ((pv, _), a) in params.iter().zip(args) {
            let (pw, ps) = nat(&self.vars[*pv].ty).unwrap_or((32, false));
            out.push((Place { base: Base::Var(*pv), off: 0, bit: None, idx: None, dbit: None, ty: self.vars[*pv].ty.clone() }, conv(a, pw, ps)));
        }
        Some(Ex::new(ExK::Call(id, out), w, s))
    }

    /// The Float (as bits) with the value of the integer `ex`.
    fn to_float(&mut self, ex: Ex, span: Span) -> Option<Ex> {
        if let ExK::Const(v) = ex.k {
            let val = if ex.signed { sign_extend(v, ex.w) } else { v as i64 };
            return Some(Ex::konst((val as f32).to_bits(), 32, false));
        }
        if !ex.signed && ex.w == 16 {
            self.sites.from_word += 1;
            if self.plan.small {
                return self.flt_call("FFromWord", vec![ex], span);
            }
        } else if !ex.signed && ex.w == 8 {
            self.sites.from_byte += 1;
            if self.plan.small {
                return self.flt_call("FFromByte", vec![ex], span);
            }
        } else {
            self.sites.from_long += 1;
        }
        if !ex.signed && ex.w == 32 {
            self.flt_call("FFromULong", vec![ex], span)
        } else {
            self.flt_call("FFromLong", vec![conv(ex, 32, true)], span)
        }
    }

    /// The value of `e` as stored in an object of type `target`: an integer is converted when the
    /// target is a Float, otherwise it is cut or extended to the target's width.
    fn value_for(&mut self, e: &'a Expr, target: &Ty) -> Option<Ex> {
        let v = self.expr(e)?;
        let (w, sg) = nat(target)?;
        if *target == Ty::Float && !matches!(self.a.types.get(&e.id), Some(Ty::Float)) {
            return self.to_float(v, e.span);
        }
        // A number stored in a Bit is cut to its low bit, as a wider value is cut to a `Bits(n)` field or a smaller integer.
        // A Bit holds only 0 or 1 (a bit of a byte is written by shifting the value into place), so every Bit target —
        // variable, element, field or register bit — stores the same bit at every optimisation level.
        if *target == Ty::Bit && matches!(self.a.types.get(&e.id), Some(Ty::Int(..))) {
            let v8 = conv(v, 8, false);
            return Some(match v8.as_const() {
                Some(c) => Ex::konst(c & 1, 8, false),
                None => Ex::new(ExK::Bin(BinKind::And, Box::new(v8), Box::new(Ex::konst(1, 8, false))), 8, false),
            });
        }
        Some(conv(v, w, sg))
    }

    /// An operation with a Float operand: arithmetic gives a Float, a comparison a Boolean.
    fn float_binary(&mut self, op: BinOp, l: &'a Expr, r: &'a Expr, e: &Expr) -> Option<Ex> {
        let name = match op {
            BinOp::Add => "FAdd",
            BinOp::Sub => "FSub",
            BinOp::Mul => "FMul",
            BinOp::Div => "FDiv",
            BinOp::Eq => "FEq",
            BinOp::Ne => "FNe",
            BinOp::Lt => "FLt",
            BinOp::Le => "FLe",
            BinOp::Gt => "FGt",
            BinOp::Ge => "FGe",
            _ => {
                self.unsupported(e.span, "this operator on a Float");
                return None;
            }
        };
        let mut lv = self.value_for(l, &Ty::Float)?;
        let mut rv = self.value_for(r, &Ty::Float)?;
        if op.is_relational() {
            // A zero (of either sign) on one side: `FSign` answers the same -1, 0, 1 or 2 from one operand.
            let is_zero = |x: &Ex| matches!(x.k, ExK::Const(_)) && x.as_const().is_some_and(|v| v & 0x7FFF_FFFF == 0);
            let mut op = op;
            let zero_cmp = (is_zero(&lv) && !matches!(rv.k, ExK::Const(_))) || (is_zero(&rv) && !matches!(lv.k, ExK::Const(_)));
            if zero_cmp {
                self.sites.zero_cmp += 1;
            } else {
                self.sites.other_cmp += 1;
            }
            if self.plan.sign && is_zero(&lv) && !matches!(rv.k, ExK::Const(_)) {
                std::mem::swap(&mut lv, &mut rv);
                op = match op {
                    BinOp::Lt => BinOp::Gt,
                    BinOp::Gt => BinOp::Lt,
                    BinOp::Le => BinOp::Ge,
                    BinOp::Ge => BinOp::Le,
                    o => o,
                };
            }
            // `Cmp` answers -1, 0, 1 (a < b, a = b, a > b) or 2 (not ordered); testing its answer
            // here saves the copy of both operands that the FEq..FGe wrappers would make.
            let c = if self.plan.sign && is_zero(&rv) && !matches!(lv.k, ExK::Const(_)) { self.flt_call("FSign", vec![lv], e.span)? } else { self.flt_call("Cmp", vec![lv, rv], e.span)? };
            let k = |v: u32| Box::new(Ex::konst(v, 8, true));
            let ex = match op {
                BinOp::Eq => ExK::Cmp(CmpKind::Eq, Box::new(c), k(0)),
                BinOp::Ne => ExK::Cmp(CmpKind::Ne, Box::new(c), k(0)),
                BinOp::Lt => ExK::Cmp(CmpKind::Eq, Box::new(c), k(0xFF)),
                BinOp::Le => ExK::Cmp(CmpKind::Le, Box::new(c), k(0)),
                BinOp::Gt => ExK::Cmp(CmpKind::Eq, Box::new(c), k(1)),
                // Only 0 and 1 are "equal or greater": below 2 when read unsigned.
                _ => ExK::Cmp(CmpKind::Lt, Box::new(Ex::new(ExK::Conv(Box::new(c)), 8, false)), Box::new(Ex::konst(2, 8, false))),
            };
            return Some(Ex::boolean(ex));
        }
        // Multiplying or dividing by a constant power of two only moves the exponent (`FScale`).
        let nonconst = |x: &Ex| !matches!(x.k, ExK::Const(_));
        let scale = |x: &Ex| match x.k {
            ExK::Const(v) if v >> 31 == 0 && v & 0x7F_FFFF == 0 && (1..=254).contains(&(v >> 23)) => Some(((v >> 23) as i32) - 127),
            _ => None,
        };
        let by = match op {
            BinOp::Mul if nonconst(&lv) => scale(&rv).map(|k| (k, false)),
            BinOp::Mul if nonconst(&rv) => scale(&lv).map(|k| (k, true)),
            BinOp::Div if nonconst(&lv) => scale(&rv).map(|k| (-k, false)),
            _ => None,
        };
        match (op, by.is_some()) {
            (BinOp::Mul, true) => self.sites.mul_scale += 1,
            (BinOp::Div, true) => self.sites.div_scale += 1,
            (BinOp::Mul, false) => self.sites.mul_other += 1,
            (BinOp::Div, false) => self.sites.div_other += 1,
            _ => {}
        }
        if let Some((k, left_const)) = by.filter(|_| self.plan.scale) {
            let x = if left_const { rv } else { lv };
            return self.flt_call("FScale", vec![x, Ex::konst(k as u8 as u32, 8, true)], e.span);
        }
        // A commutative operation whose second operand is a conversion call: run the call first, so the
        // first operand does not have to wait in a temporary (and the call's result moves to `__B` once).
        let plain = |x: &Ex| matches!(&x.k, ExK::Const(_)) || matches!(&x.k, ExK::Load(p) if p.idx.is_none() && !p.indirect());
        let flt_call = |x: &Ex| matches!(&x.k, ExK::Call(f, args) if self.flt_funcs.contains(f) && args.iter().all(|a| !a.1.has_call()));
        if matches!(op, BinOp::Add | BinOp::Sub | BinOp::Mul) && plain(&lv) && flt_call(&rv) {
            if op == BinOp::Sub {
                // `a - b` is `(b Xor $80000000) + a`.
                let flipped = Ex::new(ExK::Bin(BinKind::Xor, Box::new(rv), Box::new(Ex::konst(0x8000_0000, 32, false))), 32, false);
                return self.flt_call("FAdd", vec![flipped, lv], e.span);
            }
            std::mem::swap(&mut lv, &mut rv);
        }
        if op == BinOp::Sub {
            // `a - b` is `FAdd(a, b Xor $80000000)`; the call flips the sign of `b` in the register.
            let flipped = Ex::new(ExK::Bin(BinKind::Xor, Box::new(rv), Box::new(Ex::konst(0x8000_0000, 32, false))), 32, false);
            return self.flt_call("FAdd", vec![lv, flipped], e.span);
        }
        self.flt_call(name, vec![lv, rv], e.span)
    }

    #[allow(clippy::too_many_arguments)]
    fn binary(&mut self, op: BinOp, lv: Ex, rv: Ex, ty: &Ty, w: u8, ns: bool, e: &Expr) -> Option<Ex> {
        if op.is_relational() {
            let kind = match op {
                BinOp::Eq => CmpKind::Eq,
                BinOp::Ne => CmpKind::Ne,
                BinOp::Lt => CmpKind::Lt,
                BinOp::Gt => CmpKind::Gt,
                BinOp::Le => CmpKind::Le,
                _ => CmpKind::Ge,
            };
            // An unsigned value against a constant that fits its own width (a Word against `16384` that was typed
            // as a wider integer) is compared at its own width, not widened to the constant's.
            let fits = |c: &Ex, x: &Ex| match c.k {
                ExK::Const(v) => !x.signed && x.w < c.w && v <= mask(x.w) && (!c.signed || v & (1 << (c.w - 1)) == 0),
                _ => false,
            };
            // The unsigned value under the widening conversion the checker put round it.
            let inner = |x: &Ex| match &x.k {
                ExK::Conv(i) if !i.signed && i.w < x.w => (**i).clone(),
                _ => x.clone(),
            };
            let (lv, rv) = if fits(&rv, &inner(&lv)) {
                let l = inner(&lv);
                let r = Ex::konst(rv.as_const().unwrap_or(0), l.w, false);
                (l, r)
            } else if fits(&lv, &inner(&rv)) {
                let r = inner(&rv);
                let l = Ex::konst(lv.as_const().unwrap_or(0), r.w, false);
                (l, r)
            } else {
                (lv, rv)
            };
            let cw = lv.w.max(rv.w);
            let sg = lv.signed || rv.signed;
            return Some(Ex::boolean(ExK::Cmp(kind, Box::new(conv(lv, cw, sg)), Box::new(conv(rv, cw, sg)))));
        }
        if *ty == Ty::Bool {
            return Some(match op {
                BinOp::And => Ex::boolean(ExK::AndAlso(Box::new(lv), Box::new(rv))),
                BinOp::Or => Ex::boolean(ExK::OrElse(Box::new(lv), Box::new(rv))),
                _ => Ex::boolean(ExK::Bin(BinKind::Xor, Box::new(lv), Box::new(rv))),
            });
        }
        let kind = match op {
            BinOp::Add => BinKind::Add,
            BinOp::Sub => BinKind::Sub,
            BinOp::Mul => BinKind::Mul,
            BinOp::Div => BinKind::Div,
            BinOp::Mod => BinKind::Mod,
            BinOp::And => BinKind::And,
            BinOp::Or => BinKind::Or,
            BinOp::Xor => BinKind::Xor,
            BinOp::Shl => BinKind::Shl,
            BinOp::Shr => BinKind::Shr,
            _ => {
                self.unsupported(e.span, "this operator");
                return None;
            }
        };
        let l = conv(lv, w, ns);
        let r = if matches!(kind, BinKind::Shl | BinKind::Shr) { conv(rv, 8, false) } else { conv(rv, w, ns) };
        // Unsigned division and remainder by a power of two are a shift and a mask.
        if !ns && let Some(c) = r.as_const() {
            if kind == BinKind::Div && c.is_power_of_two() {
                return Some(Ex::new(ExK::Bin(BinKind::Shr, Box::new(l), Box::new(Ex::konst(c.trailing_zeros(), 8, false))), w, ns));
            }
            if kind == BinKind::Mod && c.is_power_of_two() {
                return Some(Ex::new(ExK::Bin(BinKind::And, Box::new(l), Box::new(Ex::konst(c - 1, w, ns))), w, ns));
            }
        }
        Some(Ex::new(ExK::Bin(kind, Box::new(l), Box::new(r)), w, ns))
    }

    /// The routine a designator calls, with its argument list, when it is a call.
    fn callee_of(&self, d: &'a Designator) -> Option<(usize, &'a [Expr], Span)> {
        let (sym, next) = match self.a.resolved.get(&d.id)? {
            // `Module.Routine(...)` is resolved to the routine itself; the member name stays in `parts`.
            Res::Sym(id) if matches!(self.a.symbols[*id].kind, SymKind::Routine { .. }) => (*id, usize::from(matches!(d.parts.first(), Some(Part::Member(_))))),
            Res::Module(u) => {
                let Some(Part::Member(n)) = d.parts.first() else { return None };
                let id = *self.unit_syms.get(&(*u, n.key()))?;
                if !matches!(self.a.symbols[id].kind, SymKind::Routine { .. }) {
                    return None;
                }
                (id, 1)
            }
            _ => return None,
        };
        let sym = self.a.call_targets.get(&d.id).copied().unwrap_or(sym);
        match d.parts.get(next) {
            Some(Part::Args(args, sp)) => Some((sym, args.as_slice(), *sp)),
            None => Some((sym, &[], d.span)),
            _ => None,
        }
    }

    fn call(&mut self, sym: usize, args: &'a [Expr], span: Span) -> Option<(FuncId, Vec<(Place, Ex)>)> {
        let id = self.func_of(sym, span)?;
        let params: Vec<(VarId, Option<Ex>)> = self.sym_func[&sym].params.clone();
        let nparams = match &self.a.symbols[sym].kind {
            SymKind::Routine { params, .. } => params.len(),
            _ => 0,
        };
        if params.len() != nparams {
            // A parameter the back end rejected has already been reported.
            return None;
        }
        let mut out = Vec::new();
        let mut lens = Vec::new();
        for (i, (pv, def)) in params.iter().enumerate() {
            let mut pty = self.vars[*pv].ty.clone();
            let ex = if self.vars[*pv].by_ref {
                pty = WORD;
                let literal = match args.get(i).and_then(|a| self.a.consts.get(&a.id)) {
                    Some(CVal::Str(t)) if matches!(self.vars[*pv].ty, Ty::Str(_)) => Some(t.bytes().take_while(|&b| b != 0).collect::<Vec<u8>>()),
                    _ => None,
                };
                let pl = if let Some(bytes) = literal {
                    if bytes.len() > 255 {
                        self.unsupported(span, "a string literal longer than 255 characters");
                        return None;
                    }
                    self.lit_place(bytes, span)
                } else {
                    let Some(arg) = args.get(i) else {
                        self.unsupported(span, "this ByRef argument");
                        return None;
                    };
                    let agg = matches!(self.vars[*pv].ty, Ty::Str(_) | Ty::Struct(_));
                    let variable = matches!(&arg.kind, ExprKind::Designator(d) if self.callee_of(d).is_none() && !self.is_intrinsic(d)) && !matches!(self.a.types.get(&arg.id), Some(Ty::Char));
                    if agg && !variable {
                        // A function result, a concatenation or a Char: worked out into a hidden object first.
                        self.agg_temp(arg)?
                    } else {
                        let ExprKind::Designator(dd) = &arg.kind else {
                            self.unsupported(span, "this ByRef argument");
                            return None;
                        };
                        let pl = self.place_idx_of(dd)?;
                        if pl.is_bit() {
                            self.unsupported(dd.span, "a bit passed ByRef");
                            return None;
                        }
                        match pl.base {
                            // A constant table is read through a RAM copy made at start-up.
                            Base::Flash(f) if pl.off == 0 && pl.idx.is_none() => self.flash_copy(f, &pl.ty.clone(), dd.span),
                            Base::Flash(_) => {
                                self.unsupported(dd.span, "part of a constant array passed by reference");
                                return None;
                            }
                            _ => pl,
                        }
                    }
                };
                if matches!(self.vars[*pv].ty, Ty::Array(..)) {
                    // The callee may ask for the array's length with `Bound`; it travels beside the address.
                    let len = match (&pl.ty, &pl.base) {
                        (Ty::Array(_, n), _) if *n > 0 => Ex::konst(*n, 16, false),
                        (Ty::Array(_, 0), Base::Ptr(src)) if pl.off == 0 && pl.idx.is_none() => {
                            self.len_fwd.push((*pv, *src));
                            Ex::new(ExK::Load(Place { base: Base::Var(*src), off: 2, bit: None, idx: None, dbit: None, ty: WORD }), 16, false)
                        }
                        _ => {
                            self.unsupported(span, "this array argument");
                            return None;
                        }
                    };
                    lens.push((Place { base: Base::Var(*pv), off: 2, bit: None, idx: None, dbit: None, ty: WORD }, len));
                }
                Ex::new(ExK::Addr(pl), 16, false)
            } else {
                let (w, s) = nat(&pty).unwrap();
                match args.get(i) {
                    Some(a) => {
                        let _ = (w, s);
                        self.value_for(a, &pty)?
                    }
                    None => def.clone()?,
                }
            };
            out.push((Place { base: Base::Var(*pv), off: 0, bit: None, idx: None, dbit: None, ty: pty }, ex));
        }
        out.append(&mut lens);
        Some((id, out))
    }

    fn designator_value(&mut self, d: &'a Designator, e: &'a Expr) -> Option<Ex> {
        if let Some((sym, args, sp)) = self.callee_of(d) {
            let (id, args) = self.call(sym, args, sp)?;
            let fi = &self.sym_func[&sym];
            let Some(rv) = fi.result else {
                self.err("E-BACKEND", e.span, "a subroutine has no value");
                return None;
            };
            let Some((w, s)) = nat(&self.vars[rv].ty) else {
                self.unsupported(e.span, &format!("a {} result here", self.vars[rv].ty));
                return None;
            };
            return Some(Ex::new(ExK::Call(id, args), w, s));
        }
        if let Some(Res::Intrinsic(name)) = self.a.resolved.get(&d.id).cloned() {
            return self.intrinsic_value(&name, d, e);
        }
        if let Some(sym) = self.handler_of(d) {
            let (_, n) = self.event_func(sym)?;
            return Some(Ex::konst(n, 8, false));
        }
        let place = self.place_idx_any(d)?;
        if let Some(k) = self.flash_const(&place) {
            return Some(k);
        }
        if let Ty::BitField { shift, width } = place.ty {
            return self.field_read(&place, shift, width, true, d.span);
        }
        let Some((w, s)) = nat(&place.ty) else {
            self.unsupported(d.span, &format!("a value of type {}", place.ty));
            return None;
        };
        if place.is_bit() && place.indirect() {
            return self.bit_read(&place, d.span);
        }
        Some(Ex::new(ExK::Load(place), w, s))
    }

    /// The statements of `If` / `ElseIf` arms. An `ElseIf` condition that needs statements first (a String function
    /// result) cannot have them run before the first test: that
    /// arm and the ones after it become an `If` inside the `Else`, behind those statements. With `first_in_pre` the
    /// statements of the first condition stay in `pre`, which the caller puts in front.
    fn if_chain(&mut self, arms: &'a [(Expr, Vec<Stmt>)], otherwise: Option<&'a [Stmt]>, ui: usize, span: Span, first_in_pre: bool) -> Option<Vec<S>> {
        let mut a = Vec::new();
        for (i, (c, b)) in arms.iter().enumerate() {
            let before = self.pre.len();
            let cv = self.expr(c)?;
            if self.pre.len() > before && (i > 0 || !first_in_pre) {
                let mut nested = self.pre.split_off(before);
                let body = self.block(b, ui);
                let rest = self.if_chain(&arms[i + 1..], otherwise, ui, span, false)?;
                Self::push(&mut nested, St::If(vec![(cv, body)], rest), span);
                if a.is_empty() {
                    return Some(nested);
                }
                return Some(vec![S { st: St::If(a, nested), span }]);
            }
            a.push((cv, self.block(b, ui)));
        }
        let o = otherwise.map(|b| self.block(b, ui)).unwrap_or_default();
        if a.is_empty() {
            return Some(o);
        }
        Some(vec![S { st: St::If(a, o), span }])
    }

    /// A run-time index as the unsigned 16-bit element number. Under `#option BoundsCheck` it is first clamped to
    /// `0..n-1` (`n` elements): `Min(ix, n - 1)` at the index's own width, unsigned, so a negative index reads as a
    /// huge one and clamps to the top. With `n` 0 the top is the run-time one of the `ByRef` array parameter `len_of`
    /// ([`Self::byref_upper`]), compared at 16 bits or more; with neither there is no check. An index whose type
    /// cannot exceed the top is left alone. The back ends read the index once when that matters (a call, a register,
    /// a `Volatile` variable), so it is evaluated where it stands, in the order written.
    fn bounds_clamp(&mut self, ix: Ex, n: u32, len_of: Option<VarId>) -> Ex {
        if !self.a.options.bounds_check || (n == 0 && len_of.is_none()) {
            return conv(ix, 16, false);
        }
        let w: u8 = match ix.w {
            8 if n > 0 => 8,
            8 | 16 => 16,
            _ => 32,
        };
        if n > 0 && w < 32 && (1u64 << w) <= u64::from(n) {
            return conv(ix, 16, false);
        }
        let x = conv(ix, w, false);
        let top = match len_of {
            Some(v) if n == 0 => conv(self.byref_upper(v), w, false),
            _ => Ex::konst(n - 1, w, false),
        };
        conv(Ex::new(ExK::Bin(BinKind::Min, Box::new(x), Box::new(top)), w, false), 16, false)
    }

    /// The highest index of the `ByRef` array parameter `v` (`Bound`): its length travels with the address, in the
    /// two bytes after it.
    fn byref_upper(&mut self, v: VarId) -> Ex {
        self.len_used.insert(v);
        let len = Ex::new(ExK::Load(Place { base: Base::Var(v), off: 2, bit: None, idx: None, dbit: None, ty: WORD }), 16, false);
        Ex::new(ExK::Bin(BinKind::Sub, Box::new(len), Box::new(Ex::konst(1, 16, false))), 16, false)
    }

    /// Element `ix` of a packed bit array: bit `ix % 8` of byte `ix / 8`. A constant index is
    /// folded into the place; otherwise the byte comes from `idx` and the bit from `dbit`.
    fn packed_element(&mut self, mut place: Place, elem: &Ty, n: u32, ix: &'a Expr) -> Option<Place> {
        if let Some(CVal::Int(c)) = self.a.consts.get(&ix.id) {
            if *c < 0 || (n > 0 && *c >= n as i128) {
                self.err("E-BOUNDS", ix.span, format!("index {c} is outside the array (0 to {})", n.saturating_sub(1)));
                return None;
            }
            place.off = *c as u32 / 8;
            place.bit = Some((*c % 8) as u8);
        } else {
            let e = self.expr(ix)?;
            let e16 = self.bounds_clamp(e, n, None);
            let byte = Ex::new(ExK::Bin(BinKind::Shr, Box::new(e16.clone()), Box::new(Ex::konst(3, 8, false))), 16, false);
            let e8 = conv(e16, 8, false);
            let bit = Ex::new(ExK::Bin(BinKind::And, Box::new(e8), Box::new(Ex::konst(7, 8, false))), 8, false);
            place.idx = Some(Box::new(byte));
            place.dbit = Some(Box::new(bit));
        }
        place.ty = elem.clone();
        Some(place)
    }

    /// The value (0 or 1) of a bit of a byte that is reached through FSR0 or TBLPTR: an element of
    /// an array picked at run time, a field of one, a `ByRef` parameter or a constant table.
    fn bit_read(&mut self, p: &Place, span: Span) -> Option<Ex> {
        if p.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(span, "a call inside the index of a bit");
            return None;
        }
        let byte = Place { bit: None, dbit: None, ty: BYTE, ..p.clone() };
        let load = Ex::new(ExK::Load(byte), 8, false);
        if let Some(n) = &p.dbit {
            let shifted = Ex::new(ExK::Bin(BinKind::Shr, Box::new(load), n.clone()), 8, false);
            return Some(Ex::new(ExK::Bin(BinKind::And, Box::new(shifted), Box::new(Ex::konst(1, 8, false))), 8, false));
        }
        let b = p.bit?;
        let masked = Ex::new(ExK::Bin(BinKind::And, Box::new(load), Box::new(Ex::konst(1 << b, 8, false))), 8, false);
        Some(if b == 0 { masked } else { Ex::new(ExK::Bin(BinKind::Shr, Box::new(masked), Box::new(Ex::konst(b as u32, 8, false))), 8, false) })
    }

    /// The value of a `Bits(n)` structure field: the byte shifted down and, when `mask`, masked to its
    /// width (otherwise the bits above the field are whatever the byte holds there).
    fn field_read(&mut self, p: &Place, shift: u8, width: u8, mask: bool, span: Span) -> Option<Ex> {
        if p.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(span, "a call inside the index of a bit-field");
            return None;
        }
        let cw = bf_bits(shift, width);
        let byte = Place { bit: None, dbit: None, ty: bf_ty(shift, width), ..p.clone() };
        let mut x = Ex::new(ExK::Load(byte), cw, false);
        let bin = |k: BinKind, l: Ex, r: Ex| Ex::new(ExK::Bin(k, Box::new(l), Box::new(r)), cw, false);
        if shift > 0 {
            x = bin(BinKind::Shr, x, Ex::konst(shift as u32, 8, false));
        }
        // A field that ends at the top bit has nothing above it to mask off after the shift.
        if mask && shift + width < cw {
            x = bin(BinKind::And, x, Ex::konst((1u32 << width) - 1, cw, false));
        }
        Some(x)
    }

    /// Stores `v` (8 bits) into a `Bits(n)` field as a read-modify-write of its byte; the bits of
    /// `v` above the field's width are dropped.
    fn field_write(&mut self, p: &Place, shift: u8, width: u8, v: Ex, span: Span) -> Option<St> {
        if p.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(span, "a call inside the index of a bit-field");
            return None;
        }
        let cw = bf_bits(shift, width);
        let byte = Place { bit: None, dbit: None, ty: bf_ty(shift, width), ..p.clone() };
        if width == cw {
            return Some(St::Assign(byte, v));
        }
        let bin = |k: BinKind, l: Ex, r: Ex| Ex::new(ExK::Bin(k, Box::new(l), Box::new(r)), cw, false);
        let mask = (1u32 << width) - 1;
        let keep = !(mask << shift) & ((1u32 << cw) - 1);
        let load = Ex::new(ExK::Load(byte.clone()), cw, false);
        let new = match v.as_const() {
            Some(c) => bin(BinKind::Or, bin(BinKind::And, load, Ex::konst(keep, cw, false)), Ex::konst((c & mask) << shift, cw, false)),
            None => {
                let mut x = v;
                if shift + width < cw {
                    x = bin(BinKind::And, x, Ex::konst(mask, cw, false));
                }
                if shift > 0 {
                    x = bin(BinKind::Shl, x, Ex::konst(shift as u32, 8, false));
                }
                bin(BinKind::Or, bin(BinKind::And, load, Ex::konst(keep, cw, false)), x)
            }
        };
        Some(St::Assign(byte, new))
    }

    /// Stores 0 or 1 (`v`, 8 bits) into a bit read by `bit_read`, as a read-modify-write of its
    /// byte. `toggle` flips the bit instead.
    fn bit_write(&mut self, p: &Place, v: Option<Ex>, span: Span) -> Option<St> {
        if p.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(span, "a call inside the index of a bit");
            return None;
        }
        if let Ty::BitField { shift, width } = p.ty {
            return self.field_write(p, shift, width, v?, span);
        }
        let byte = Place { bit: None, dbit: None, ty: BYTE, ..p.clone() };
        let load = Ex::new(ExK::Load(byte.clone()), 8, false);
        let bin = |k: BinKind, l: Ex, r: Ex| Ex::new(ExK::Bin(k, Box::new(l), Box::new(r)), 8, false);
        if let Some(n) = &p.dbit {
            let mask = bin(BinKind::Shl, Ex::konst(1, 8, false), (**n).clone());
            let cleared = |load: Ex, mask: Ex| bin(BinKind::And, load, Ex::new(ExK::Com(Box::new(mask)), 8, false));
            let new = match v {
                None => bin(BinKind::Xor, load, mask),
                Some(v) => match v.as_const() {
                    Some(0) => cleared(load, mask),
                    Some(_) => bin(BinKind::Or, load, mask),
                    None => {
                        let shifted = bin(BinKind::Shl, v, (**n).clone());
                        bin(BinKind::Or, cleared(load, mask), shifted)
                    }
                },
            };
            return Some(St::Assign(byte, new));
        }
        let b = p.bit?;
        let mask = 1u32 << b;
        let new = match v {
            // Toggle.
            None => bin(BinKind::Xor, load, Ex::konst(mask, 8, false)),
            Some(v) => match v.as_const() {
                Some(0) => bin(BinKind::And, load, Ex::konst(!mask, 8, false)),
                Some(_) => bin(BinKind::Or, load, Ex::konst(mask, 8, false)),
                None => {
                    let shifted = if b == 0 { v } else { bin(BinKind::Shl, v, Ex::konst(b as u32, 8, false)) };
                    bin(BinKind::Or, bin(BinKind::And, load, Ex::konst(!mask, 8, false)), shifted)
                }
            },
        };
        Some(St::Assign(byte, new))
    }

    /// `bit_write` as it is emitted. The write is a read-modify-write of a byte that other bits
    /// may share (neighbouring elements of a packed bit array, other fields of a structure), so
    /// when the program has an interrupt handler it runs with the global interrupt enable off:
    /// a handler that changed another bit of the byte between the read and the write would have
    /// its change overwritten. The enable is put back only if it was set on entry, so a write
    /// made in a handler or in code that disabled interrupts leaves them as they were. A value
    /// that is not trivially cheap is worked out first so the window stays short.
    fn bit_store(&mut self, p: &Place, v: Option<Ex>, span: Span, out: &mut Vec<S>) {
        let has_isr = self.a.symbols.iter().any(|s| matches!(s.kind, SymKind::Interrupt { .. }));
        // The global enable is bit 7 of `INTCON` (Q10) or of `INTCON0` (vectored interrupt controller).
        // On the dsPIC33 it is bit 15 of `INTCON2`: bit 7 of its second byte.
        let intcon = if has_isr {
            self.reg_place("INTCON", span)
                .or_else(|| self.reg_place("INTCON0", span))
                .or_else(|| self.reg_place("INTCON2", span).map(|p| Place { off: 1, ty: BYTE, ..p }))
        } else {
            None
        };
        // A `Bits(8)` field is a whole byte: one store, nothing to protect.
        let whole = matches!(p.ty, Ty::BitField { shift, width } if width == bf_bits(shift, width));
        let intcon = if whole { None } else { intcon };
        let fty = match p.ty {
            Ty::BitField { shift, width } => bf_ty(shift, width),
            _ => BYTE,
        };
        let fw = nat(&fty).map_or(8, |t| t.0);
        let Some(intcon) = intcon else {
            // The byte is read inside the new value, so a call in the value runs first and its result
            // is held: the call may itself change another field of the byte.
            let v = match v {
                Some(x) if x.has_call() => {
                    let t = self.hidden_var(fty.clone());
                    Self::push(out, St::Assign(t.clone(), x), span);
                    Some(Ex::new(ExK::Load(t), fw, false))
                }
                other => other,
            };
            if let Some(st) = self.bit_write(p, v, span) {
                Self::push(out, st, span);
            }
            return;
        };
        let v = match v {
            Some(x) if !matches!(x.k, ExK::Const(_) | ExK::Load(_)) || x.has_call() => {
                let t = self.hidden_var(fty.clone());
                Self::push(out, St::Assign(t.clone(), x), span);
                Some(Ex::new(ExK::Load(t), fw, false))
            }
            other => other,
        };
        let Some(write) = self.bit_write(p, v, span) else { return };
        let saved = self.hidden_var(BYTE);
        Self::push(out, St::Assign(saved.clone(), Ex::new(ExK::Load(intcon), 8, false)), span);
        Self::push(out, St::Int { level: Level::High, on: false }, span);
        Self::push(out, write, span);
        let was_on = Ex::new(ExK::Bin(BinKind::And, Box::new(Ex::new(ExK::Load(saved), 8, false)), Box::new(Ex::konst(0x80, 8, false))), 8, false);
        let cond = Ex::boolean(ExK::Cmp(CmpKind::Ne, Box::new(was_on), Box::new(Ex::konst(0, 8, false))));
        let on = vec![S { st: St::Int { level: Level::High, on: true }, span }];
        Self::push(out, St::If(vec![(cond, on)], Vec::new()), span);
    }

    /// `AddressOf(x)` / `@x`: the data address of a variable, register, array or element (a
    /// `Word`), or the program-memory address of a routine or constant table (a `LongWord`).
    fn address_value(&mut self, arg: &'a Expr) -> Option<Ex> {
        let ExprKind::Designator(d) = &arg.kind else {
            self.unsupported(arg.span, "the address of this");
            return None;
        };
        if let Some((sym, _, _)) = self.callee_of(d) {
            let f = self.func_of(sym, arg.span)?;
            return Some(Ex::new(ExK::FuncAddr(f), 32, false));
        }
        let p = self.place_idx_of(d)?;
        if p.is_bit() {
            self.unsupported(arg.span, "the address of a bit");
            return None;
        }
        if let Base::Flash(t) = p.base {
            if p.idx.is_some() {
                self.unsupported(arg.span, "the address of a constant table element chosen at run time");
                return None;
            }
            return Some(Ex::new(ExK::FlashAddr(t, p.off), 32, false));
        }
        if p.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(arg.span, "a call inside the index of AddressOf");
            return None;
        }
        Some(Ex::new(ExK::Addr(p), 16, false))
    }

    fn intrinsic_value(&mut self, name: &str, d: &'a Designator, e: &'a Expr) -> Option<Ex> {
        let args: &[Expr] = match d.parts.first() {
            Some(Part::Args(a, _)) => a,
            _ => &[],
        };
        let ty = self.a.types.get(&e.id).cloned().unwrap_or(BYTE);
        match name {
            "float" => self.value_for(&args[0], &Ty::Float),
            "addressof" => self.address_value(&args[0]),
            "byte" | "word" | "integer" | "longword" | "longint" | "shortint" | "char" => {
                let (w, s) = nat(&ty)?;
                let x = self.expr(&args[0])?;
                if matches!(self.a.types.get(&args[0].id), Some(Ty::Float)) {
                    // Truncates toward zero, then cuts to the target like any integer conversion.
                    let l = self.flt_call("FToLong", vec![x], e.span)?;
                    return Some(conv(l, w, s));
                }
                Some(conv(x, w, s))
            }
            "boolean" | "bit" => {
                let x = self.expr(&args[0])?;
                let argty = self.a.types.get(&args[0].id).cloned().unwrap_or(BYTE);
                if argty == Ty::Float && name == "boolean" {
                    return self.flt_call("FNe", vec![x, Ex::konst(0, 32, false)], e.span).map(|c| Ex::boolean(c.k));
                }
                if matches!(argty, Ty::Bool | Ty::Bit) {
                    return Some(Ex { signed: false, ..x });
                }
                if name == "bit" {
                    // Like the other integer conversions, Bit keeps the low bits of the number: its lowest one
                    // (the rule a plain store into a Bit follows). Sema allows only 0 and 1 as constants.
                    let v8 = conv(x, 8, false);
                    return Some(match v8.as_const() {
                        Some(c) => Ex::konst(c & 1, 8, false),
                        None => Ex::new(ExK::Bin(BinKind::And, Box::new(v8), Box::new(Ex::konst(1, 8, false))), 8, false),
                    });
                }
                let zero = Ex::konst(0, x.w, x.signed);
                Some(Ex::boolean(ExK::Cmp(CmpKind::Ne, Box::new(x), Box::new(zero))))
            }
            "val" => self.val_of_str(&args[0], e.span),
            "bound" => {
                // Only an array parameter gets here (sema folds the others): its length travels
                // with the address, in the two bytes after it.
                let Some(Expr { kind: ExprKind::Designator(dd), .. }) = args.first() else {
                    self.unsupported(e.span, "`Bound` of this");
                    return None;
                };
                let p = self.place_idx_of(dd)?;
                let Base::Ptr(v) = p.base else {
                    self.unsupported(e.span, "`Bound` of this");
                    return None;
                };
                if p.off != 0 || p.idx.is_some() || !matches!(p.ty, Ty::Array(_, 0)) {
                    self.unsupported(e.span, "`Bound` of this");
                    return None;
                }
                Some(self.byref_upper(v))
            }
            // Clear the sign bit.
            "abs" if matches!(self.a.types.get(&args[0].id), Some(Ty::Float)) => {
                let x = self.expr(&args[0])?;
                Some(Ex::new(ExK::Bin(BinKind::And, Box::new(x), Box::new(Ex::konst(0x7FFF_FFFF, 32, false))), 32, false))
            }
            // |x| = x + ((-2x) & mask), mask = all ones when x < 0. Unsigned values are their own magnitude.
            "abs" => {
                let (w, s) = nat(&ty)?;
                let x = conv(self.expr(&args[0])?, w, s);
                if !s {
                    return Some(x);
                }
                if x.has_call() {
                    self.unsupported(e.span, "a call inside the argument of Abs");
                    return None;
                }
                Some(Ex::new(ExK::Abs(Box::new(x)), w, true))
            }
            // Codegen picks with skip instructions (unsigned Byte) or a compare and a conditional copy; PIC18 `-O0` and signed
            // PIC16 ones use the mask form when each operand may be read twice.
            "min" | "max" => {
                let (w, s) = nat(&ty)?;
                let a = conv(self.expr(&args[0])?, w, s);
                let b = conv(self.expr(&args[1])?, w, s);
                if a.has_call() || b.has_call() {
                    self.unsupported(e.span, &format!("a call inside the arguments of {}", if name == "min" { "Min" } else { "Max" }));
                    return None;
                }
                let max = name == "max";
                Some(Ex::new(ExK::Bin(if max { BinKind::Max } else { BinKind::Min }, Box::new(a), Box::new(b)), w, s))
            }
            // The branches are statements run under an `If` (they may contain calls), and the value is a hidden variable.
            "tern" => {
                let (w, s) = nat(&ty)?;
                let c = self.expr(&args[0])?;
                let before = self.pre.len();
                let a = conv(self.expr(&args[1])?, w, s);
                let a_pre = self.pre.split_off(before);
                let b = conv(self.expr(&args[2])?, w, s);
                let b_pre = self.pre.split_off(before);
                let h = self.hidden_var(ty.clone());
                let (mut then, mut other) = (a_pre, b_pre);
                Self::push(&mut then, St::Assign(h.clone(), a), e.span);
                Self::push(&mut other, St::Assign(h.clone(), b), e.span);
                Self::push(&mut self.pre, St::If(vec![(c, then)], other), e.span);
                if ty == Ty::Bool {
                    return Some(Ex::boolean(ExK::Load(h)));
                }
                Some(Ex::new(ExK::Load(h), w, s))
            }
            n => {
                self.unsupported(e.span, &format!("the intrinsic `{n}`"));
                None
            }
        }
    }

    // ---- strings -------------------------------------------------------------------------

    /// The pieces a String expression is made of: literals, String variables and Chars joined by `+`.
    fn str_parts(&mut self, e: &'a Expr, out: &mut Vec<StrSrc>, pre: &mut Vec<S>) -> Option<()> {
        let ty = self.a.types.get(&e.id).cloned();
        if let Some(c) = self.a.consts.get(&e.id) {
            let bytes: Vec<u8> = match c {
                CVal::Str(t) => t.bytes().take_while(|&b| b != 0).collect(),
                CVal::Int(i) if ty == Some(Ty::Char) => vec![*i as u8].into_iter().filter(|&b| b != 0).collect(),
                _ => {
                    self.unsupported(e.span, "this string constant");
                    return None;
                }
            };
            if !bytes.is_empty() {
                out.push(StrSrc::Lit(bytes));
            }
            return Some(());
        }
        match (&e.kind, ty) {
            (ExprKind::Binary(BinOp::Add, l, r), Some(Ty::Str(_))) => {
                self.str_parts(l, out, pre)?;
                self.str_parts(r, out, pre)
            }
            (ExprKind::Designator(d), Some(Ty::Str(n))) if self.callee_of(d).is_some() => {
                // Copied out at once: the next call may reuse the frame the result is in.
                let r = self.agg_call(e, pre)??;
                let tmp = self.hidden_var(Ty::Str(n));
                Self::push(pre, St::StrSet { dst: tmp.clone(), cap: n, parts: vec![StrSrc::Ram(r)], keep: false }, e.span);
                out.push(StrSrc::Ram(tmp));
                Some(())
            }
            (ExprKind::Designator(d), Some(Ty::Str(n))) if matches!(self.a.resolved.get(&d.id), Some(Res::Intrinsic(_))) => {
                // `Left$` / `Mid$` / `Right$` / `Str$`: built into a hidden String ahead of the statement.
                let Some(Res::Intrinsic(name)) = self.a.resolved.get(&d.id).cloned() else { return None };
                let args: &'a [Expr] = match d.parts.first() {
                    Some(Part::Args(a, _)) => a,
                    _ => &[],
                };
                let tmp = self.hidden_var(Ty::Str(n));
                if name == "str$" {
                    self.num_core(tmp.clone(), &args[0], e.span, pre);
                } else {
                    let src = match (&args[0].kind, self.a.consts.get(&args[0].id)) {
                        (_, Some(CVal::Str(t))) => {
                            let bytes: Vec<u8> = t.bytes().take_while(|&b| b != 0).collect();
                            self.lit_place(bytes, args[0].span)
                        }
                        (ExprKind::Designator(sd), _) if self.callee_of(sd).is_none() && !self.is_intrinsic(sd) => self.place_idx_of(sd)?,
                        _ => self.agg_temp(&args[0])?,
                    };
                    self.slice_core(name.trim_end_matches('$'), tmp.clone(), src, &args[1..], e.span, pre);
                }
                out.push(StrSrc::Ram(tmp));
                Some(())
            }
            (ExprKind::Designator(d), Some(Ty::Str(_))) => {
                let mut p = self.place_idx_of(d)?;
                if p.bit.is_some() {
                    self.unsupported(d.span, "this string");
                    return None;
                }
                self.hoist_idx(&mut p, d.span, pre);
                out.push(StrSrc::Ram(p));
                Some(())
            }
            (_, Some(Ty::Char)) => {
                let x = self.expr(e)?;
                out.push(StrSrc::Char(Box::new(conv(x, 8, false))));
                Some(())
            }
            _ => {
                self.unsupported(e.span, "this string expression");
                None
            }
        }
    }

    /// Size of a whole structure or array that is cleared or copied, if the back end can do it.
    fn block_bytes(&mut self, p: &Place, span: Span, what: &str) -> Option<u32> {
        let bytes = self.size_of(&p.ty);
        if bytes == 0 {
            self.unsupported(span, &format!("{what} of a {} of unknown size", p.ty));
            return None;
        }
        if p.is_bit() || p.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(span, &format!("{what} of this place"));
            return None;
        }
        Some(bytes)
    }

    /// A call of a routine that returns a structure or a String: the call is emitted and the place its result
    /// is left in is returned (valid until the next call). None when `e` is not such a call.
    fn agg_call(&mut self, e: &'a Expr, out: &mut Vec<S>) -> Option<Option<Place>> {
        let ExprKind::Designator(d) = &e.kind else { return None };
        let (sym, args, sp) = self.callee_of(d)?;
        let (id, a) = self.call(sym, args, sp)?;
        let rv = self.sym_func[&sym].result;
        let Some(rv) = rv.filter(|&v| matches!(self.vars[v].ty, Ty::Struct(_) | Ty::Str(_))) else { return None };
        Self::push(out, St::Call(id, a), e.span);
        // A `Reentrant` routine leaves the result where its callers' frame restore does not reach.
        let at = self.sym_func[&sym].out.unwrap_or(rv);
        Some(Some(Place { base: Base::Var(at), off: 0, bit: None, idx: None, dbit: None, ty: self.vars[rv].ty.clone() }))
    }

    /// True when the designator names a built-in routine (`Left$`, `Abs`, ...) rather than a variable.
    fn is_intrinsic(&self, d: &Designator) -> bool {
        matches!(self.a.resolved.get(&d.id), Some(Res::Intrinsic(_)))
    }

    /// A String or structure argument that is not a variable (a function result, a concatenation, a Char) worked out
    /// into a hidden object, ahead of the statement; the place of that object.
    fn agg_temp(&mut self, e: &'a Expr) -> Option<Place> {
        let mut pre = Vec::new();
        let ty = self.a.types.get(&e.id).cloned();
        let is_call = matches!(&e.kind, ExprKind::Designator(d) if self.callee_of(d).is_some());
        let place = match ty {
            Some(Ty::Struct(_) | Ty::Str(_)) if is_call => {
                let Some(Some(r)) = self.agg_call(e, &mut pre) else {
                    self.unsupported(e.span, "this argument");
                    return None;
                };
                let tmp = self.hidden_var(r.ty.clone());
                let st = match r.ty {
                    Ty::Str(cap) => St::StrSet { dst: tmp.clone(), cap, parts: vec![StrSrc::Ram(r)], keep: false },
                    _ => St::Copy { dst: tmp.clone(), src: r.clone(), bytes: self.size_of(&r.ty) },
                };
                Self::push(&mut pre, st, e.span);
                tmp
            }
            Some(Ty::Str(_) | Ty::Char) => {
                let mut parts = Vec::new();
                self.str_parts(e, &mut parts, &mut pre)?;
                // Sized for the longest text it can hold.
                let cap = match ty {
                    Some(Ty::Str(n)) => n,
                    _ => 1,
                };
                if cap > 255 {
                    self.unsupported(e.span, "a string longer than 255 characters");
                    return None;
                }
                let tmp = self.hidden_var(Ty::Str(cap));
                Self::push(&mut pre, St::StrSet { dst: tmp.clone(), cap, parts, keep: false }, e.span);
                tmp
            }
            _ => {
                self.unsupported(e.span, "this argument");
                return None;
            }
        };
        self.pre.append(&mut pre);
        Some(place)
    }

    /// `a = b` for two structures (or two arrays) of one type: a block copy.
    fn copy_assign(&mut self, dst: Place, value: &'a Expr, span: Span, out: &mut Vec<S>) {
        if dst.idx.as_ref().is_some_and(|i| i.has_call()) {
            self.unsupported(span, "assigning to an element whose index calls a routine");
            return;
        }
        let src = match self.agg_call(value, out) {
            Some(Some(r)) => r,
            Some(None) => return,
            None => {
                let ExprKind::Designator(d) = &value.kind else {
                    self.unsupported(span, "this structure or array value");
                    return;
                };
                let Some(src) = self.place_idx_of(d) else { return };
                src
            }
        };
        let Some(bytes) = self.block_bytes(&dst, span, "assigning") else { return };
        if self.size_of(&dst.ty) != self.size_of(&src.ty) {
            self.unsupported(span, "assigning between arrays of different sizes");
            return;
        }
        if self.block_bytes(&src, span, "assigning").is_none() {
            return;
        }
        Self::push(out, St::Copy { dst, src, bytes }, span);
    }

    /// An index that reads an array or calls a routine would disturb the string pointer the copy sets up
    /// first, so it is worked out beforehand into a hidden Word.
    fn hoist_idx(&mut self, p: &mut Place, span: Span, pre: &mut Vec<S>) {
        if p.idx.as_ref().is_some_and(|i| i.has_call() || i.uses_fsr()) {
            let h = self.hidden_var(WORD);
            let idx = p.idx.take().unwrap();
            Self::push(pre, St::Assign(h.clone(), *idx), span);
            p.idx = Some(Box::new(Ex::new(ExK::Load(h), 16, false)));
        }
    }

    fn str_assign(&mut self, mut dst: Place, cap: u32, value: &'a Expr, span: Span, out: &mut Vec<S>) {
        let mut pre = Vec::new();
        self.hoist_idx(&mut dst, span, &mut pre);
        match self.agg_call(value, &mut pre) {
            Some(Some(r)) => {
                out.append(&mut pre);
                Self::push(out, St::StrSet { dst, cap, parts: vec![StrSrc::Ram(r)], keep: false }, span);
                return;
            }
            Some(None) => return,
            None => {}
        }
        let mut parts = Vec::new();
        if self.str_parts(value, &mut parts, &mut pre).is_none() {
            return;
        }
        out.append(&mut pre);
        // `s = s + x` appends in place. The target anywhere else on the right would be
        // overwritten before it is read.
        let same = |p: &StrSrc| matches!(p, StrSrc::Ram(q) if q.base == dst.base && q.off == dst.off && q.idx == dst.idx);
        // Elements picked at run time can be the same string whatever their indices say. A `ByRef` parameter points at a
        // string the caller chose: any variable, or what another `ByRef` parameter points at.
        let via_ptr = |a: &Base, b: &Base| match (a, b) {
            (Base::Ptr(x), Base::Ptr(y)) => x != y,
            (Base::Ptr(_), Base::Var(_)) | (Base::Var(_), Base::Ptr(_)) => true,
            _ => false,
        };
        let may_alias = |p: &StrSrc| matches!(p, StrSrc::Ram(q) if (q.base == dst.base && (q.idx.is_some() || dst.idx.is_some())) || via_ptr(&q.base, &dst.base));
        let keep = parts.first().is_some_and(same);
        if parts.iter().skip(1).any(|p| same(p) || may_alias(p)) {
            // Built in a hidden String of the target's size, then copied over it.
            let tmp = self.hidden_var(Ty::Str(cap));
            Self::push(out, St::StrSet { dst: tmp.clone(), cap, parts, keep: false }, span);
            Self::push(out, St::StrSet { dst, cap, parts: vec![StrSrc::Ram(tmp)], keep: false }, span);
            return;
        }
        Self::push(out, St::StrSet { dst, cap, parts, keep }, span);
    }

    /// A byte count or position limited to `max`: a constant, or a hidden Byte set once.
    fn clamp_byte(&mut self, x: Ex, max: u32, span: Span, out: &mut Vec<S>) -> Ex {
        if let Some(c) = x.as_const() {
            let v = if x.signed { sign_extend(c, x.w) } else { c as i64 };
            return Ex::konst(v.clamp(0, max as i64) as u32, 8, false);
        }
        let h = self.hidden_var(BYTE);
        let load = Ex::new(ExK::Load(h.clone()), 8, false);
        if x.w <= 8 && !x.signed && max >= 255 {
            Self::push(out, St::Assign(h, x), span);
            return load;
        }
        let wide = self.hidden_var(if x.w > 16 { LONGWORD } else { WORD });
        let (ww, wb) = if x.w > 16 { (32, 32) } else { (16, 16) };
        let wl = || Ex::new(ExK::Load(wide.clone()), ww, false);
        // A negative value reads as a huge unsigned one and so clamps to `max`.
        Self::push(out, St::Assign(wide.clone(), conv(x, wb, false)), span);
        let over = Ex::boolean(ExK::Cmp(CmpKind::Gt, Box::new(wl()), Box::new(Ex::konst(max, ww, false))));
        let set_max = vec![S { st: St::Assign(h.clone(), Ex::konst(max, 8, false)), span }];
        let set_val = vec![S { st: St::Assign(h, conv(wl(), 8, false)), span }];
        Self::push(out, St::If(vec![(over, set_max)], set_val), span);
        load
    }

    /// Character `k` (a hidden Byte) of a string place.
    fn str_elem(p: &Place, k: &Place) -> Place {
        let kx = conv(Ex::new(ExK::Load(k.clone()), 8, false), 16, false);
        let idx = match &p.idx {
            Some(prev) => Ex::new(ExK::Bin(BinKind::Add, prev.clone(), Box::new(kx)), 16, false),
            None => kx,
        };
        Place { idx: Some(Box::new(idx)), ty: Ty::Char, ..p.clone() }
    }

    /// `Str(dst, n)`: the decimal text of `n`, cut off at the destination's size. Digits are taken from the low end
    /// into a hidden String and copied back to front, so no digit count is needed first.
    fn str_of_num(&mut self, args: &'a [Expr], span: Span, out: &mut Vec<S>) {
        let ExprKind::Designator(dd) = &args[0].kind else {
            self.unsupported(span, "this destination");
            return;
        };
        let Some(mut dst) = self.place_idx_of(dd) else { return };
        if !matches!(dst.ty, Ty::Str(_)) {
            self.unsupported(span, "this destination");
            return;
        }
        if dst.is_bit() {
            self.unsupported(span, "this string");
            return;
        }
        self.hoist_idx(&mut dst, span, out);
        self.num_core(dst, &args[1], span, out);
    }

    /// The decimal text of the number `arg` written into `dst`.
    fn num_core(&mut self, dst: Place, arg: &'a Expr, span: Span, out: &mut Vec<S>) {
        let Ty::Str(cap) = dst.ty else { return };
        // A known number is text at compile time.
        if let Some(CVal::Int(c)) = self.a.consts.get(&arg.id) {
            let text = c.to_string().into_bytes();
            let take = text.len().min(cap as usize);
            Self::push(out, St::StrSet { dst, cap, parts: vec![StrSrc::Lit(text[..take].to_vec())], keep: false }, span);
            return;
        }
        let aty = self.a.types.get(&arg.id).cloned().unwrap_or(BYTE);
        let Some((aw, asg)) = nat(&aty) else {
            self.unsupported(arg.span, "this number");
            return;
        };
        let Some(x) = self.expr(arg) else { return };
        // Digits are worked out at the argument's own width (a Byte needs no 32-bit division).
        let w = aw.max(8);
        let digits = match w {
            8 => 3,
            16 => 5,
            _ => 10,
        };
        let uty = Ty::Int(w, false);
        let (m, n, k, neg) = (self.hidden_var(uty.clone()), self.hidden_var(BYTE), self.hidden_var(BYTE), self.hidden_var(BYTE));
        let buf = self.hidden_var(Ty::Str(digits + 1));
        let load = |p: &Place, w: u8| Ex::new(ExK::Load(p.clone()), w, false);
        let cmp = |c: CmpKind, a: Ex, b: Ex| Ex::boolean(ExK::Cmp(c, Box::new(a), Box::new(b)));
        let bin = |o: BinKind, a: Ex, b: Ex, w: u8| Ex::new(ExK::Bin(o, Box::new(a), Box::new(b)), w, false);
        Self::push(out, St::Assign(neg.clone(), Ex::konst(0, 8, false)), span);
        if asg {
            let sv = self.hidden_var(Ty::Int(w, true));
            Self::push(out, St::Assign(sv.clone(), conv(x, w, true)), span);
            let svl = Ex::new(ExK::Load(sv.clone()), w, true);
            let negative = vec![
                S { st: St::Assign(neg.clone(), Ex::konst(1, 8, false)), span },
                S { st: St::Assign(m.clone(), conv(Ex::new(ExK::Neg(Box::new(svl.clone())), w, true), w, false)), span },
            ];
            let positive = vec![S { st: St::Assign(m.clone(), conv(svl.clone(), w, false)), span }];
            Self::push(out, St::If(vec![(cmp(CmpKind::Lt, svl, Ex::konst(0, w, true)), negative)], positive), span);
        } else {
            Self::push(out, St::Assign(m.clone(), conv(x, w, false)), span);
        }
        Self::push(out, St::Assign(n.clone(), Ex::konst(0, 8, false)), span);
        let ten = || Ex::konst(10, w, false);
        let digit = conv(bin(BinKind::Mod, load(&m, w), ten(), w), 8, false);
        let body = vec![
            S { st: St::Assign(Self::str_elem(&buf, &n), bin(BinKind::Add, digit, Ex::konst(48, 8, false), 8)), span },
            S { st: St::Assign(m.clone(), bin(BinKind::Div, load(&m, w), ten(), w)), span },
            S { st: St::Add(n.clone(), 1), span },
        ];
        Self::push(out, St::Repeat(body, cmp(CmpKind::Eq, load(&m, w), Ex::konst(0, w, false))), span);
        if asg {
            let sign = vec![
                S { st: St::Assign(Self::str_elem(&buf, &n), Ex::konst(45, 8, false)), span },
                S { st: St::Add(n.clone(), 1), span },
            ];
            Self::push(out, St::If(vec![(cmp(CmpKind::Ne, load(&neg, 8), Ex::konst(0, 8, false)), sign)], vec![]), span);
        }
        Self::push(out, St::Assign(k.clone(), Ex::konst(0, 8, false)), span);
        let room = cmp(CmpKind::Lt, load(&k, 8), Ex::konst(cap.min(255), 8, false));
        let more = cmp(CmpKind::Ne, load(&n, 8), Ex::konst(0, 8, false));
        let copy = vec![
            S { st: St::Add(n.clone(), u32::MAX), span },
            S { st: St::Assign(Self::str_elem(&dst, &k), Ex::new(ExK::Load(Self::str_elem(&buf, &n)), 8, false)), span },
            S { st: St::Add(k.clone(), 1), span },
        ];
        Self::push(out, St::While(Ex::boolean(ExK::AndAlso(Box::new(more), Box::new(room))), copy), span);
        Self::push(out, St::Assign(Self::str_elem(&dst, &k), Ex::konst(0, 8, false)), span);
    }

    /// `Val(s)`: the LongInt a String starts with. The statements that read it run ahead of the statement it is in.
    fn val_of_str(&mut self, arg: &'a Expr, span: Span) -> Option<Ex> {
        let mut src = match (&arg.kind, self.a.consts.get(&arg.id)) {
            (_, Some(CVal::Str(t))) => {
                let bytes: Vec<u8> = t.bytes().take_while(|&b| b != 0).collect();
                self.lit_place(bytes, arg.span)
            }
            (ExprKind::Designator(sd), _) if self.callee_of(sd).is_none() && !self.is_intrinsic(sd) => self.place_idx_of(sd)?,
            _ => self.agg_temp(arg)?,
        };
        if !matches!(src.ty, Ty::Str(_)) || src.is_bit() {
            self.unsupported(span, "this string");
            return None;
        }
        let mut pre = Vec::new();
        self.hoist_idx(&mut src, span, &mut pre);
        let (acc, i, c, neg) = (self.hidden_var(LONGINT), self.hidden_var(BYTE), self.hidden_var(BYTE), self.hidden_var(BYTE));
        let byte = |p: &Place| Ex::new(ExK::Load(p.clone()), 8, false);
        let cmp = |k: CmpKind, a: Ex, b: Ex| Ex::boolean(ExK::Cmp(k, Box::new(a), Box::new(b)));
        let at = Self::str_elem(&src, &i);
        Self::push(&mut pre, St::Assign(i.clone(), Ex::konst(0, 8, false)), span);
        Self::push(&mut pre, St::Assign(neg.clone(), Ex::konst(0, 8, false)), span);
        Self::push(&mut pre, St::Assign(c.clone(), byte(&at)), span);
        let minus = vec![S { st: St::Assign(neg.clone(), Ex::konst(1, 8, false)), span }, S { st: St::Add(i.clone(), 1), span }];
        let plus = vec![S { st: St::Add(i.clone(), 1), span }];
        let arms = vec![(cmp(CmpKind::Eq, byte(&c), Ex::konst(45, 8, false)), minus), (cmp(CmpKind::Eq, byte(&c), Ex::konst(43, 8, false)), plus)];
        Self::push(&mut pre, St::If(arms, vec![]), span);
        Self::push(&mut pre, St::Assign(acc.clone(), Ex::konst(0, 32, true)), span);
        // The digit is the character less '0'; anything else (the Null included) is 10 or more as a Byte.
        let d = c.clone();
        let next = || S { st: St::Assign(d.clone(), Ex::new(ExK::Bin(BinKind::Sub, Box::new(byte(&Self::str_elem(&src, &i))), Box::new(Ex::konst(48, 8, false))), 8, false)), span };
        let a32 = Ex::new(ExK::Load(acc.clone()), 32, true);
        let step = Ex::new(
            ExK::Bin(BinKind::Add, Box::new(Ex::new(ExK::Bin(BinKind::Mul, Box::new(a32), Box::new(Ex::konst(10, 32, true))), 32, true)), Box::new(conv(byte(&d), 32, true))),
            32,
            true,
        );
        Self::push(&mut pre, next().st, span);
        let body = vec![S { st: St::Assign(acc.clone(), step), span }, S { st: St::Add(i.clone(), 1), span }, next()];
        Self::push(&mut pre, St::While(cmp(CmpKind::Lt, byte(&d), Ex::konst(10, 8, false)), body), span);
        let flip = vec![S { st: St::Assign(acc.clone(), Ex::new(ExK::Neg(Box::new(Ex::new(ExK::Load(acc.clone()), 32, true))), 32, true)), span }];
        Self::push(&mut pre, St::If(vec![(cmp(CmpKind::Ne, byte(&neg), Ex::konst(0, 8, false)), flip)], vec![]), span);
        self.pre.append(&mut pre);
        Some(Ex::new(ExK::Load(acc), 32, true))
    }

    /// `Left`, `Mid` and `Right`: copy part of a String into another, cut off at the destination's size.
    /// Positions count from 0, as in `s(i)`. Written out as loops, so both back ends take it as it is.
    fn str_slice(&mut self, name: &str, args: &'a [Expr], span: Span, out: &mut Vec<S>) {
        let ExprKind::Designator(dd) = &args[0].kind else {
            self.unsupported(span, "this destination");
            return;
        };
        let Some(dst) = self.place_idx_of(dd) else { return };
        let Ty::Str(_) = dst.ty else {
            self.unsupported(span, "this destination");
            return;
        };
        let src = match (&args[1].kind, self.a.consts.get(&args[1].id)) {
            (_, Some(CVal::Str(t))) => {
                let bytes: Vec<u8> = t.bytes().take_while(|&b| b != 0).collect();
                self.lit_place(bytes, args[1].span)
            }
            (ExprKind::Designator(sd), _) => {
                let Some(p) = self.place_idx_of(sd) else { return };
                p
            }
            _ => {
                self.unsupported(args[1].span, "this string expression");
                return;
            }
        };
        self.slice_core(name, dst, src, &args[2..], span, out);
    }

    /// The loops of `Left` / `Mid` / `Right`: `src` cut into `dst` by the position and count expressions `counts`.
    fn slice_core(&mut self, name: &str, dst: Place, src: Place, counts: &'a [Expr], span: Span, out: &mut Vec<S>) {
        let Ty::Str(cap) = dst.ty else { return };
        if !matches!(src.ty, Ty::Str(_)) || src.is_bit() || dst.is_bit() {
            self.unsupported(span, "this string");
            return;
        }
        // An element of an array of strings picked by an index that reads an array or calls a routine.
        let (mut dst, mut src) = (dst, src);
        self.hoist_idx(&mut dst, span, out);
        self.hoist_idx(&mut src, span, out);
        let Some(counts) = counts.iter().map(|a| self.expr(a)).collect::<Option<Vec<_>>>() else { return };
        let mut counts = counts.into_iter();
        let byte = |p: &Place| Ex::new(ExK::Load(p.clone()), 8, false);
        let cmp = |k: CmpKind, a: Ex, b: Ex| Ex::boolean(ExK::Cmp(k, Box::new(a), Box::new(b)));
        let elem = Self::str_elem;
        let (i, k) = (self.hidden_var(BYTE), self.hidden_var(BYTE));
        let not_end = |i: &Place| cmp(CmpKind::Ne, byte(&elem(&src, i)), Ex::konst(0, 8, false));
        let lim = match name {
            "left" => {
                let n = counts.next().unwrap();
                let lim = self.clamp_byte(n, cap, span, out);
                Self::push(out, St::Assign(i.clone(), Ex::konst(0, 8, false)), span);
                lim
            }
            "mid" => {
                let st = counts.next().unwrap();
                let st = self.clamp_byte(st, 255, span, out);
                let lim = match counts.next() {
                    Some(n) => self.clamp_byte(n, cap, span, out),
                    None => Ex::konst(cap.min(255), 8, false),
                };
                Self::push(out, St::Assign(i.clone(), Ex::konst(0, 8, false)), span);
                if st.as_const() != Some(0) {
                    let cond = Ex::boolean(ExK::AndAlso(Box::new(cmp(CmpKind::Lt, byte(&i), st)), Box::new(not_end(&i))));
                    Self::push(out, St::While(cond, vec![S { st: St::Add(i.clone(), 1), span }]), span);
                }
                lim
            }
            _ => {
                let n = counts.next().unwrap();
                let n = self.clamp_byte(n, 255, span, out);
                Self::push(out, St::Assign(i.clone(), Ex::konst(0, 8, false)), span);
                Self::push(out, St::While(not_end(&i), vec![S { st: St::Add(i.clone(), 1), span }]), span);
                // Start `n` characters before the end, or at the start for a short string.
                let shorter = cmp(CmpKind::Gt, byte(&i), n.clone());
                let back = Ex::new(ExK::Bin(BinKind::Sub, Box::new(byte(&i)), Box::new(n)), 8, false);
                let to_back = vec![S { st: St::Assign(i.clone(), back), span }];
                let to_zero = vec![S { st: St::Assign(i.clone(), Ex::konst(0, 8, false)), span }];
                Self::push(out, St::If(vec![(shorter, to_back)], to_zero), span);
                Ex::konst(cap.min(255), 8, false)
            }
        };
        Self::push(out, St::Assign(k.clone(), Ex::konst(0, 8, false)), span);
        let cond = Ex::boolean(ExK::AndAlso(Box::new(cmp(CmpKind::Lt, byte(&k), lim)), Box::new(not_end(&i))));
        let body = vec![
            S { st: St::Assign(elem(&dst, &k), byte(&elem(&src, &i))), span },
            S { st: St::Add(i.clone(), 1), span },
            S { st: St::Add(k.clone(), 1), span },
        ];
        Self::push(out, St::While(cond, body), span);
        Self::push(out, St::Assign(elem(&dst, &k), Ex::konst(0, 8, false)), span);
    }

    /// `ToUpper` / `ToLower`: change the letters of a String (or a Char) in place.
    fn case_change(&mut self, upper: bool, args: &'a [Expr], span: Span, out: &mut Vec<S>) {
        let ExprKind::Designator(dd) = &args[0].kind else {
            self.unsupported(span, "this argument");
            return;
        };
        let Some(mut p) = self.place_idx_of(dd) else { return };
        if p.is_bit() {
            self.unsupported(span, "this argument");
            return;
        }
        self.hoist_idx(&mut p, span, out);
        let byte = |p: &Place| Ex::new(ExK::Load(p.clone()), 8, false);
        let cmp = |k: CmpKind, a: Ex, b: Ex| Ex::boolean(ExK::Cmp(k, Box::new(a), Box::new(b)));
        // One character: a letter of the other case is within 26 of its first letter.
        let (first, op) = if upper { (b'a', BinKind::Sub) } else { (b'A', BinKind::Add) };
        let fix = |c: Place| {
            let off = Ex::new(ExK::Bin(BinKind::Sub, Box::new(byte(&c)), Box::new(Ex::konst(u32::from(first), 8, false))), 8, false);
            let moved = Ex::new(ExK::Bin(op, Box::new(byte(&c)), Box::new(Ex::konst(32, 8, false))), 8, false);
            let body = vec![S { st: St::Assign(c, moved), span }];
            St::If(vec![(cmp(CmpKind::Lt, off, Ex::konst(26, 8, false)), body)], Vec::new())
        };
        if let Ty::Str(_) = p.ty {
            let i = self.hidden_var(BYTE);
            Self::push(out, St::Assign(i.clone(), Ex::konst(0, 8, false)), span);
            let ch = Self::str_elem(&p, &i);
            let cond = cmp(CmpKind::Ne, byte(&ch), Ex::konst(0, 8, false));
            let body = vec![S { st: fix(ch), span }, S { st: St::Add(i.clone(), 1), span }];
            Self::push(out, St::While(cond, body), span);
        } else {
            Self::push(out, fix(p), span);
        }
    }

    fn str_compare(&mut self, op: BinOp, l: &'a Expr, r: &'a Expr, e: &Expr) -> Option<Ex> {
        let (mut lp, mut rp) = (Vec::new(), Vec::new());
        let mut pre = Vec::new();
        self.str_parts(l, &mut lp, &mut pre)?;
        self.str_parts(r, &mut rp, &mut pre)?;
        self.pre.append(&mut pre);
        // An empty literal compares as the Null string; a concatenation is built into a hidden String first.
        let side = |this: &mut Self, v: Vec<StrSrc>, x: &Expr| match v.len() {
            0 => Some(StrSrc::Lit(Vec::new())),
            1 => v.into_iter().next(),
            _ => match this.a.types.get(&x.id) {
                Some(Ty::Str(n)) if *n <= 255 => Some(StrSrc::Cat { tmp: this.hidden_var(Ty::Str(*n)), parts: v }),
                _ => None,
            },
        };
        let (Some(a), Some(b)) = (side(self, lp, l), side(self, rp, r)) else {
            self.unsupported(e.span, "comparing a concatenation longer than 255 characters");
            return None;
        };
        let (a, b) = match (a, b) {
            (a @ (StrSrc::Ram(_) | StrSrc::Cat { .. }), b @ (StrSrc::Ram(_) | StrSrc::Lit(_) | StrSrc::Cat { .. })) => (a, b),
            (a @ StrSrc::Lit(_), b @ (StrSrc::Ram(_) | StrSrc::Cat { .. })) => (b, a),
            _ => {
                self.unsupported(e.span, "this string comparison");
                return None;
            }
        };
        let eq = Ex::boolean(ExK::StrEq(a, b));
        Some(if op == BinOp::Ne { Ex::boolean(ExK::NotB(Box::new(eq))) } else { eq })
    }

    /// A static RAM copy of a string literal, filled at start-up, for a `ByRefConst` argument.
    fn lit_place(&mut self, bytes: Vec<u8>, span: Span) -> Place {
        let len = bytes.len() as u32;
        let ty = Ty::Str(len);
        let v = match self.lits.get(&bytes) {
            Some(&v) => v,
            None => {
                let saved = self.cur_func.take();
                let v = self.new_var(format!("__STRLIT{}", self.lits.len()), "(string literal)", ty.clone(), VarKind::Hidden, None);
                self.cur_func = saved;
                self.lits.insert(bytes.clone(), v);
                if !bytes.is_empty() {
                    let dst = Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
                    self.startup.push(S { st: St::StrSet { dst, cap: len, parts: vec![StrSrc::Lit(bytes)], keep: false }, span });
                }
                v
            }
        };
        Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty }
    }

    // ---- statements ----------------------------------------------------------------------

    fn label_id(&mut self, name: &Ident) -> LabelId {
        let key = name.key();
        if let Some(&l) = self.labels.get(&key) {
            return l;
        }
        let id = self.label_names.len();
        self.label_names.push(format!("L_{}_{}", id, sanitize(&name.name)));
        self.labels.insert(key, id);
        id
    }

    pub fn block(&mut self, ss: &'a [Stmt], ui: usize) -> Vec<S> {
        let mut out = Vec::new();
        for s in ss {
            self.stmt(s, ui, &mut out);
        }
        out
    }

    fn push(out: &mut Vec<S>, st: St, span: Span) {
        out.push(S { st, span });
    }

    fn stmt(&mut self, s: &'a Stmt, ui: usize, out: &mut Vec<S>) {
        self.with_pre(out, |this, out| this.stmt_inner(s, ui, out));
    }

    fn stmt_inner(&mut self, s: &'a Stmt, ui: usize, out: &mut Vec<S>) {
        let span = s.span;
        match &s.kind {
            StmtKind::Assign { target, value } => {
                let Some(p) = self.place_idx_any(target) else { return };
                if let Ty::Str(cap) = p.ty {
                    self.str_assign(p, cap, value, span, out);
                    return;
                }
                if matches!(p.ty, Ty::Struct(_) | Ty::Array(..)) {
                    self.copy_assign(p, value, span, out);
                    return;
                }
                if let Ty::BitField { shift, width } = p.ty {
                    // A constant that does not fit the field was refused by the semantic pass.
                    let Some(v) = self.value_for(value, &bf_ty(shift, width)) else { return };
                    self.bit_store(&p, Some(v), span, out);
                    return;
                }
                if nat(&p.ty).is_none() {
                    self.unsupported(target.span, &format!("assigning a {}", p.ty));
                    return;
                }
                let Some(v) = self.value_for(value, &p.ty) else { return };
                if p.is_bit() && p.indirect() {
                    self.bit_store(&p, Some(v), span, out);
                    return;
                }
                Self::push(out, St::Assign(p, v), span);
            }
            StmtKind::Call(d) => self.call_stmt(d, span, out),
            StmtKind::If { arms, otherwise } => {
                if let Some(sts) = self.if_chain(arms, otherwise.as_deref(), ui, span, true) {
                    out.extend(sts);
                }
            }
            StmtKind::IfGoto { cond, label } => {
                let Some(cv) = self.expr(cond) else { return };
                let l = self.label_id(label);
                Self::push(out, St::If(vec![(cv, vec![S { st: St::Goto(l), span }])], vec![]), span);
            }
            StmtKind::Select { subject, cases, otherwise } => self.select(subject, cases, otherwise.as_deref(), ui, span, out),
            StmtKind::While { cond, body } => {
                let Some(cv) = self.expr(cond) else { return };
                let mut cond_pre = std::mem::take(&mut self.pre);
                let b = self.block(body, ui);
                if cond_pre.is_empty() {
                    Self::push(out, St::While(cv, b), span);
                } else {
                    // The condition needs statements run on every pass: `While True` with the test at the top.
                    let leave = Ex::boolean(ExK::NotB(Box::new(cv)));
                    Self::push(&mut cond_pre, St::If(vec![(leave, vec![S { st: St::Break, span }])], vec![]), span);
                    cond_pre.extend(b);
                    Self::push(out, St::While(Ex::konst(1, 8, false), cond_pre), span);
                }
            }
            StmtKind::Repeat { body, until } => {
                let b = self.block(body, ui);
                let Some(cv) = self.expr(until) else { return };
                if !self.pre.is_empty() {
                    self.unsupported(until.span, "a String or structure function result, Str or Val in an Until condition");
                    return;
                }
                Self::push(out, St::Repeat(b, cv), span);
            }
            StmtKind::For { var, from, to, step, body } => self.for_stmt(var, from, to, step.as_ref(), body, ui, span, out),
            StmtKind::Break => Self::push(out, St::Break, span),
            StmtKind::Continue => Self::push(out, St::Continue, span),
            StmtKind::Exit => self.push_return(out, span),
            StmtKind::GoTo(l) if self.in_save > 0 => self.unsupported(l.span, "Goto inside Save"),
            StmtKind::GoSub(l) if self.in_save > 0 => self.unsupported(l.span, "GoSub inside Save"),
            StmtKind::SubReturn if self.in_save > 0 => self.unsupported(span, "Return inside Save"),
            StmtKind::GoSub(l) => {
                let id = self.label_id(l);
                Self::push(out, St::GoSub(id), span);
            }
            StmtKind::SubReturn => Self::push(out, St::SubRet, span),
            StmtKind::Label(l) if self.in_save > 0 => self.unsupported(l.span, "a label inside Save"),
            StmtKind::GoTo(l) => {
                let id = self.label_id(l);
                Self::push(out, St::Goto(id), span);
            }
            StmtKind::Label(l) => {
                let id = self.label_id(l);
                Self::push(out, St::Label(id), span);
            }
            StmtKind::Save { items, body } => {
                let mut its = Vec::new();
                for it in items {
                    match it {
                        SaveItem::Int(..) => its.push(SaveIt::Regs),
                        SaveItem::Designator(d) => {
                            if let Some((sym, _, sp)) = self.callee_of(d) {
                                if let Some(f) = self.func_of(sym, sp) {
                                    its.push(SaveIt::Func(f));
                                    // The static copy of a `Reentrant` structure or String result belongs to no frame.
                                    if let Some(o) = self.sym_func[&sym].out {
                                        its.push(SaveIt::Var(o));
                                    }
                                }
                            } else if let Some(p) = self.place_of(d) {
                                match p.base {
                                    Base::Var(v) if !p.indirect() => its.push(SaveIt::Var(v)),
                                    _ => self.unsupported(d.span, "this item in Save (only variables, routines and 0)"),
                                }
                            }
                        }
                    }
                }
                let id = self.n_saves;
                self.n_saves += 1;
                self.in_save += 1;
                let b = self.block(body, ui);
                self.in_save -= 1;
                Self::push(out, St::Save { id, items: its, body: b }, span);
            }
            StmtKind::Asm { lines, .. } => Self::push(out, St::Asm(lines.clone()), span),
            StmtKind::Enable(n) | StmtKind::Disable(n) => {
                let on = matches!(s.kind, StmtKind::Enable(_));
                match self.a.enables.get(&n.span).map(|&sym| &self.a.symbols[sym].kind) {
                    Some(SymKind::Interrupt { priority }) => Self::push(out, St::Int { level: level_of(priority), on }, span),
                    _ => self.err("E-ENABLE", n.span, format!("`{}` does not name an Interrupt", n.name)),
                }
            }
        }
    }

    /// A return from the routine being lowered. A `Reentrant` routine with a structure or String result leaves it
    /// in its static copy first.
    fn push_return(&self, out: &mut Vec<S>, span: Span) {
        if let Some((rv, ov)) = self.cur_out {
            let ty = self.vars[rv].ty.clone();
            let at = |v: VarId| Place { base: Base::Var(v), off: 0, bit: None, idx: None, dbit: None, ty: ty.clone() };
            Self::push(out, St::Copy { dst: at(ov), src: at(rv), bytes: self.vars[rv].bytes }, span);
        }
        Self::push(out, St::Return, span);
    }

    fn call_stmt(&mut self, d: &'a Designator, span: Span, out: &mut Vec<S>) {
        if let Some((sym, args, sp)) = self.callee_of(d) {
            if let Some((id, a)) = self.call(sym, args, sp) {
                Self::push(out, St::Call(id, a), span);
            }
            return;
        }
        if let Some(Part::Args(args, _)) = d.parts.last()
            && !matches!(self.a.resolved.get(&d.id), Some(Res::Intrinsic(_)))
        {
            let n = d.parts.len() - 1;
            if let Some(held) = self.place_inner_parts(d, &d.parts[..n])
                && matches!(held.ty, Ty::EventVar(_))
            {
                if let Some((id, a)) = self.event_call(held, args) {
                    let call = S { st: St::Call(id, a), span };
                    if self.in_isr && self.in_save == 0 {
                        // The shared dispatcher and the handlers use storage the interrupted code may be
                        // using, so the call saves the working registers and every frame it can reach.
                        let sid = self.n_saves;
                        self.n_saves += 1;
                        Self::push(out, St::Save { id: sid, items: vec![SaveIt::Regs], body: vec![call] }, span);
                    } else {
                        out.push(call);
                    }
                }
                return;
            }
        }
        let Some(Res::Intrinsic(name)) = self.a.resolved.get(&d.id).cloned() else {
            self.unsupported(span, "this statement");
            return;
        };
        let args: &'a [Expr] = match d.parts.first() {
            Some(Part::Args(a, _)) => a,
            _ => &[],
        };
        // The first argument as a place, for the intrinsics that act on one.
        let arg_place = |this: &mut Self| -> Option<Place> {
            match args.first().map(|a| &a.kind) {
                Some(ExprKind::Designator(dd)) => {
                    if matches!(name.as_str(), "inc" | "dec" | "clear") {
                        this.place_idx_any(dd)
                    } else if matches!(name.as_str(), "high" | "low" | "toggle") {
                        this.place_idx_of(dd)
                    } else {
                        this.place_of(dd)
                    }
                }
                _ => None,
            }
        };
        match name.as_str() {
            "inc" | "dec" => {
                let Some(p) = arg_place(self) else { return };
                if let Ty::BitField { shift, width } = p.ty {
                    // Read, add and store back; the store drops what carries out of the field.
                    let cw = bf_bits(shift, width);
                    let amt = match args.get(1) {
                        Some(a) => match self.expr(a) {
                            Some(x) => conv(x, cw, false),
                            None => return,
                        },
                        None => Ex::konst(1, cw, false),
                    };
                    if amt.has_call() {
                        self.unsupported(span, "a call inside the amount of Inc/Dec");
                        return;
                    }
                    // Unmasked: bits above the field only affect bits above it in a sum, and the store masks.
                    let Some(cur) = self.field_read(&p, shift, width, false, span) else { return };
                    let kind = if name == "inc" { BinKind::Add } else { BinKind::Sub };
                    let sum = Ex::new(ExK::Bin(kind, Box::new(cur), Box::new(amt)), cw, false);
                    self.bit_store(&p, Some(sum), span, out);
                    return;
                }
                if p.ty == Ty::Float {
                    self.unsupported(span, "Inc/Dec of a Float");
                    return;
                }
                let amount_ex = match args.get(1) {
                    Some(a) => {
                        let Some((w, sg)) = nat(&p.ty) else { return };
                        match self.expr(a) {
                            Some(x) => Some(conv(x, w, sg)),
                            None => return,
                        }
                    }
                    None => None,
                };
                if let Some(amt) = amount_ex {
                    if p.is_bit() {
                        self.unsupported(span, "Inc/Dec of a bit with an amount");
                        return;
                    }
                    if p.idx.as_ref().is_some_and(|i| i.has_call()) || amt.has_call() {
                        self.unsupported(span, "a call inside the index or amount of Inc/Dec");
                        return;
                    }
                    if let (Some(c), false) = (amt.as_const(), p.indirect()) {
                        let delta = if name == "inc" { c } else { 0u32.wrapping_sub(c) };
                        Self::push(out, St::Add(p, delta), span);
                        return;
                    }
                    let Some((w, sg)) = nat(&p.ty) else { return };
                    let load = Ex::new(ExK::Load(p.clone()), w, sg);
                    let kind = if name == "inc" { BinKind::Add } else { BinKind::Sub };
                    let sum = Ex::new(ExK::Bin(kind, Box::new(load), Box::new(amt)), w, sg);
                    Self::push(out, St::Assign(p, sum), span);
                    return;
                }
                let delta = if name == "inc" { 1u32 } else { u32::MAX };
                if p.is_bit() && p.indirect() {
                    self.unsupported(span, "Inc/Dec of a bit reached through a pointer or index");
                    return;
                }
                if p.indirect() {
                    // The index is evaluated twice, so it must not contain a call.
                    let Some((w, sg)) = nat(&p.ty) else { return };
                    if p.idx.as_ref().is_some_and(|i| i.has_call()) {
                        self.unsupported(span, "a call inside the index of Inc/Dec");
                        return;
                    }
                    let load = Ex::new(ExK::Load(p.clone()), w, sg);
                    let sum = Ex::new(ExK::Bin(BinKind::Add, Box::new(load), Box::new(Ex::konst(delta, w, sg))), w, sg);
                    Self::push(out, St::Assign(p, sum), span);
                } else {
                    Self::push(out, St::Add(p, delta), span);
                }
            }
            "clear" => {
                let Some(p) = arg_place(self) else { return };
                if let Ty::BitField { shift, width } = p.ty {
                    self.bit_store(&p, Some(Ex::konst(0, bf_bits(shift, width), false)), span, out);
                    return;
                }
                if p.is_bit() && p.indirect() {
                    self.bit_store(&p, Some(Ex::konst(0, 8, false)), span, out);
                    return;
                }
                match nat(&p.ty) {
                    None if matches!(p.ty, Ty::Str(_)) => {
                        // The text is empty once its first byte is Null.
                        let first = Place { ty: Ty::Char, ..p };
                        Self::push(out, St::Assign(first, Ex::konst(0, 8, false)), span);
                    }
                    Some((w, sg)) if p.indirect() => Self::push(out, St::Assign(p, Ex::konst(0, w, sg)), span),
                    Some(_) => Self::push(out, St::Clear(p), span),
                    None if matches!(p.ty, Ty::Struct(_) | Ty::Array(..)) => {
                        let Some(bytes) = self.block_bytes(&p, span, "Clear") else { return };
                        Self::push(out, St::ClearMem(p, bytes), span);
                    }
                    None => self.unsupported(span, &format!("Clear of a {}", p.ty)),
                }
            }
            "high" | "low" | "toggle" => {
                let Some(p) = arg_place(self) else { return };
                if p.is_bit() && p.indirect() {
                    let v = match name.as_str() {
                        "high" => Some(Ex::konst(1, 8, false)),
                        "low" => Some(Ex::konst(0, 8, false)),
                        _ => None,
                    };
                    self.bit_store(&p, v, span, out);
                    return;
                }
                if p.bit.is_some() {
                    let st = match name.as_str() {
                        "high" => St::SetBit(p, true),
                        "low" => St::SetBit(p, false),
                        _ => St::ToggleBit(p),
                    };
                    Self::push(out, st, span);
                } else {
                    if p.idx.as_ref().is_some_and(|i| i.has_call()) {
                        self.unsupported(span, "a call inside the index of High/Low/Toggle");
                        return;
                    }
                    // A Boolean or Bit variable holds 0 or 1 in a byte.
                    let v = match name.as_str() {
                        "high" => Ex::konst(1, 8, false),
                        "low" => Ex::konst(0, 8, false),
                        _ => Ex::new(ExK::Bin(BinKind::Xor, Box::new(Ex::new(ExK::Load(p.clone()), 8, false)), Box::new(Ex::konst(1, 8, false))), 8, false),
                    };
                    Self::push(out, St::Assign(p, v), span);
                }
            }
            "input" | "output" => {
                let Some(p) = arg_place(self) else { return };
                Self::push(out, St::Direction { place: p, output: name == "output" }, span);
            }
            "pinmode" => self.pin_mode(args, span, out),
            "pinset" => self.pin_latch(args, true, span, out),
            "pinclear" => self.pin_latch(args, false, span, out),
            "pinpullup" => self.pin_pullup(args, span, out),
            "delayms" | "delayus" => {
                let Some(x) = self.expr(&args[0]) else { return };
                Self::push(out, if name == "delayms" { St::DelayMs(x) } else { St::DelayUs(x) }, span);
            }
            "terminate" | "stop" => Self::push(out, St::Halt, span),
            "clrwdt" => Self::push(out, St::Asm(vec!["clrwdt".to_string()]), span),
            "left" | "mid" | "right" => self.str_slice(&name, args, span, out),
            "toupper" | "tolower" => self.case_change(name == "toupper", args, span, out),
            "str" => self.str_of_num(args, span, out),
            n => self.unsupported(span, &format!("the intrinsic `{n}`")),
        }
    }

    /// `PinMode(pin, Mode)`, `PinSet(pin)`, `PinClear(pin)` and `PinPullup([Enable|Disable,] pin)`. The pin is a port bit,
    /// a whole port, or a constant pin number (A0 = 0, B0 = 8, ...). Input and Output write TRISx as `Input(pin)` /
    /// `Output(pin)` do; PullUp and PinPullup write the pin's WPUx bit; PinSet and PinClear write LATx without changing
    /// the direction.
    fn pin_mode(&mut self, args: &'a [Expr], span: Span, out: &mut Vec<S>) {
        let mode = match args.get(1).map(|a| &a.kind) {
            Some(ExprKind::Designator(m)) => m.head.key(),
            _ => return,
        };
        self.pin_op(&args[0], PinOp::Mode(mode), span, out);
    }

    /// `PinSet(pin)` / `PinClear(pin)`: the output latch bit high / low, direction unchanged.
    fn pin_latch(&mut self, args: &'a [Expr], high: bool, span: Span, out: &mut Vec<S>) {
        self.pin_op(&args[0], PinOp::Latch(high), span, out);
    }

    /// `PinPullup(pin)` or `PinPullup(Enable|On|Disable|Off, pin)`.
    fn pin_pullup(&mut self, args: &'a [Expr], span: Span, out: &mut Vec<S>) {
        let enable = match args.len() {
            2 => match &args[0].kind {
                ExprKind::Designator(m) => !matches!(m.head.key().as_str(), "disable" | "off"),
                _ => return,
            },
            _ => true,
        };
        self.pin_op(&args[args.len() - 1], PinOp::Pullup(enable), span, out);
    }

    /// The (register prefix, set the bit) changes an operation makes besides the TRISx write of Input / Output.
    fn pin_op_regs(op: &PinOp) -> Vec<(&'static str, bool)> {
        match op {
            PinOp::Mode(m) => match m.as_str() {
                "pullup" => vec![("WPU", true)],
                "input_pullup" => vec![("TRIS", true), ("WPU", true)],
                "output" => vec![("TRIS", false)],
                _ => vec![("TRIS", true)],
            },
            PinOp::Latch(h) => vec![("LAT", *h)],
            PinOp::Pullup(e) => vec![("WPU", *e)],
        }
    }

    fn pin_op(&mut self, pin: &'a Expr, op: PinOp, span: Span, out: &mut Vec<S>) {
        let place = match (self.a.consts.get(&pin.id), &pin.kind) {
            (Some(CVal::Int(n)), _) => {
                let (port, bit) = (*n / 8, (*n % 8) as u8);
                let found = if port < 12 { self.reg_place(&format!("PORT{}", (b'A' + port as u8) as char), span) } else { None };
                match found {
                    Some(p) => Place { bit: Some(bit), ..p },
                    None => {
                        self.err("E-PIN", pin.span, format!("pin {n} is not a pin of this device"));
                        return;
                    }
                }
            }
            (_, ExprKind::Designator(dd)) => {
                let Some(p) = self.place_of(dd) else { return };
                if p.is_bit() && !matches!(p.base, Base::Abs { .. }) {
                    self.err("E-PIN", pin.span, "this command needs a port bit, a port or a pin number, not a Bit variable");
                    return;
                }
                if !matches!(p.base, Base::Abs { .. }) || p.idx.is_some() {
                    self.pin_op_run(pin, &op, span, out);
                    return;
                }
                p
            }
            _ => {
                self.pin_op_run(pin, &op, span, out);
                return;
            }
        };
        let Base::Abs { name: port, .. } = &place.base else { return };
        if !port.starts_with("PORT") {
            self.err("E-PIN", pin.span, format!("this command needs a port pin, found {port}"));
            return;
        }
        for (prefix, set) in Self::pin_op_regs(&op) {
            if prefix == "TRIS" {
                Self::push(out, St::Direction { place: place.clone(), output: !set }, span);
                continue;
            }
            let reg = format!("{prefix}{}", &port[4..]);
            match self.reg_place(&reg, span) {
                Some(w) => {
                    let w = Place { off: place.off, bit: place.bit, ..w };
                    if w.bit.is_some() {
                        Self::push(out, St::SetBit(w, set), span);
                    } else {
                        Self::push(out, St::Assign(w, Ex::konst(if set { 0xFF } else { 0 }, 8, false)), span);
                    }
                }
                None if prefix == "WPU" => self.diags.warn("W-NOPULLUP", span, format!("this device has no {reg} register, so the pin has no internal pull-up resistor and the request is ignored")),
                None => self.err("E-PIN", pin.span, format!("this device has no {reg} register")),
            }
        }
    }

    /// A pin number known only at run time. The port is picked by `pin >> 3` and the bit by `1 << (pin & 7)`,
    /// then TRISx, LATx or WPUx are changed by read-modify-write, as the `pinio` routines do: do not use it on a port
    /// that an interrupt handler also changes. A pin number the device does not have changes nothing.
    fn pin_op_run(&mut self, pin: &'a Expr, op: &PinOp, span: Span, out: &mut Vec<S>) {
        let Some(x) = self.expr(pin) else { return };
        if x.w > 8 {
            self.unsupported(pin.span, "a pin number wider than a Byte (convert it with Byte(...))");
            return;
        }
        let pv = self.hidden_var(BYTE);
        let mv = self.hidden_var(BYTE);
        let k8 = |v: u32| Ex::konst(v, 8, false);
        let load = |p: &Place| Ex::new(ExK::Load(p.clone()), 8, false);
        let bin = |k: BinKind, a: Ex, b: Ex| Ex::new(ExK::Bin(k, Box::new(a), Box::new(b)), 8, false);
        Self::push(out, St::Assign(pv.clone(), conv(x, 8, false)), span);
        let low3 = bin(BinKind::And, load(&pv), k8(7));
        Self::push(out, St::Assign(mv.clone(), bin(BinKind::Shl, k8(1), low3)), span);
        let mut arms = Vec::new();
        let mut no_wpu = Vec::new();
        for port in 0..12u32 {
            let letter = (b'A' + port as u8) as char;
            if self.reg_place(&format!("PORT{letter}"), span).is_none() {
                continue;
            }
            let mut body = Vec::new();
            for (prefix, set) in Self::pin_op_regs(op) {
                let reg = format!("{prefix}{letter}");
                let Some(r) = self.reg_place(&reg, span) else {
                    if prefix == "WPU" {
                        no_wpu.push(reg);
                    }
                    continue;
                };
                let m = if set { load(&mv) } else { bin(BinKind::Xor, load(&mv), k8(255)) };
                let v = bin(if set { BinKind::Or } else { BinKind::And }, load(&r), m);
                body.push(S { st: St::Assign(r, v), span });
            }
            if body.is_empty() {
                continue;
            }
            let sel = bin(BinKind::Shr, load(&pv), k8(3));
            arms.push((Ex::boolean(ExK::Cmp(CmpKind::Eq, Box::new(sel), Box::new(k8(port)))), body));
        }
        if !no_wpu.is_empty() {
            self.diags.warn("W-NOPULLUP", span, format!("this device has no {} register, so those pins have no internal pull-up resistor and the request is ignored for them", no_wpu.join(" or ")));
        }
        if !arms.is_empty() {
            Self::push(out, St::If(arms, Vec::new()), span);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn for_stmt(&mut self, var: &'a Designator, from: &'a Expr, to: &'a Expr, step: Option<&'a Expr>, body: &'a [Stmt], ui: usize, span: Span, out: &mut Vec<S>) {
        let Some(vp) = self.place_of(var) else { return };
        if vp.ty == Ty::Float {
            self.unsupported(var.span, "a Float loop variable");
            return;
        }
        let (w, sg) = nat(&vp.ty).unwrap();
        let step_v = match step {
            None => 1i64,
            Some(se) => match self.a.consts.get(&se.id) {
                Some(CVal::Int(i)) => *i as i64,
                _ => {
                    self.unsupported(se.span, "a For step that is not a constant");
                    return;
                }
            },
        };
        let (Some(f), Some(t)) = (self.expr(from), self.expr(to)) else { return };
        let (f, t) = (conv(f, w, sg), conv(t, w, sg));
        let limit = if t.as_const().is_some() {
            t
        } else {
            let h = self.hidden_var(vp.ty.clone());
            Self::push(out, St::Assign(h.clone(), t), span);
            Ex::new(ExK::Load(h), w, sg)
        };
        let b = self.block(body, ui);
        if let (Some(fv), Some(lv), Base::Var(vid), None, None) = (f.as_const(), limit.as_const(), &vp.base, &vp.idx, vp.bit) {
            let v = |x: u32| if sg { sign_extend(x, w) } else { x as i64 };
            let (fv, lv) = (v(fv), v(lv));
            let span_len = if step_v > 0 { lv - fv } else { fv - lv };
            let s = step_v.abs();
            let global = self.vars[*vid].kind == VarKind::Global;
            if step_v != 0 && span_len >= 0 && span_len / s < 255 {
                // The loop runs span_len / s + 1 times and ends with the last value it took.
                let n = span_len / s + 1;
                let last = fv + (n - 1) * step_v;
                let pure = !blocks_count_loop(&b, *vid, global, true);
                // A loop that reads a Byte variable stepping by one compares it with the last value (movlw / xorwf / bz,
                // 3 words) instead of keeping a hidden counter (a byte of RAM and two words to load it).
                let compare = !pure && w == 8 && s == 1;
                if !compare && (pure || !blocks_count_loop(&b, *vid, global, false)) {
                    let counter = self.hidden_var(crate::types::BYTE);
                    if pure {
                        Self::push(out, St::Count { counter, count: n as u8, body: b, step: None }, span);
                        Self::push(out, St::Assign(vp, Ex::konst(last as u32, w, sg)), span);
                    } else {
                        Self::push(out, St::Assign(vp.clone(), f), span);
                        Self::push(out, St::Count { counter, count: n as u8, body: b, step: Some((vp, step_v as u32)) }, span);
                    }
                    return;
                }
            }
        }
        Self::push(out, St::For { var: vp, from: f, limit, step: step_v, body: b, free: false }, span);
    }

    fn select(&mut self, subject: &'a Expr, cases: &'a [Case], otherwise: Option<&'a [Stmt]>, ui: usize, span: Span, out: &mut Vec<S>) {
        let Some(sv) = self.expr(subject) else { return };
        let (w, sg) = (sv.w, sv.signed);
        let sty = if sg { Ty::Int(w, true) } else { Ty::Int(w, false) };
        // The arms are lowered first: a subject that is a plain variable none of them can write is compared in place,
        // without the hidden copy (a movff and a byte of RAM; a Word subject is also copied once less into the compare).
        let bodies: Vec<Vec<S>> = cases.iter().map(|c| self.block(&c.body, ui)).collect();
        let o = otherwise.map(|b| self.block(b, ui)).unwrap_or_default();
        let in_place = match &sv.k {
            ExK::Load(p) if p.off == 0 && p.bit.is_none() && p.idx.is_none() && p.dbit.is_none() => match p.base {
                Base::Var(v) => {
                    let var = &self.vars[v];
                    let global = var.kind == VarKind::Global;
                    // A global could be changed by a handler between two of the tests; the copy is a snapshot.
                    let stable = !global || !self.a.symbols.iter().any(|s| matches!(s.kind, SymKind::Interrupt { .. }));
                    let ok = matches!(var.kind, VarKind::Global | VarKind::Local | VarKind::Param) && !var.volatile && !var.by_ref && var.bytes == u32::from(w) / 8 && stable;
                    ok && !bodies.iter().chain(std::iter::once(&o)).any(|b| blocks_count_loop(b, v, global, false))
                }
                _ => false,
            },
            _ => false,
        };
        let h = if in_place {
            let ExK::Load(p) = &sv.k else { unreachable!() };
            p.clone()
        } else {
            let h = self.hidden_var(sty);
            Self::push(out, St::Assign(h.clone(), sv), span);
            h
        };
        let load = |h: &Place| Ex::new(ExK::Load(h.clone()), w, sg);
        let cmp = |k: CmpKind, a: Ex, b: Ex| Ex::boolean(ExK::Cmp(k, Box::new(a), Box::new(b)));
        let mut arms = Vec::new();
        for (c, body) in cases.iter().zip(bodies) {
            let mut cond: Option<Ex> = None;
            for cc in &c.conds {
                let one = match cc {
                    CaseCond::Value(e) => {
                        let Some(v) = self.expr(e) else { return };
                        cmp(CmpKind::Eq, load(&h), conv(v, w, sg))
                    }
                    CaseCond::Range(lo, hi) => {
                        let (Some(l), Some(u)) = (self.expr(lo), self.expr(hi)) else { return };
                        let a = cmp(CmpKind::Ge, load(&h), conv(l, w, sg));
                        let b = cmp(CmpKind::Le, load(&h), conv(u, w, sg));
                        Ex::boolean(ExK::AndAlso(Box::new(a), Box::new(b)))
                    }
                    CaseCond::Rel(op, e) => {
                        let Some(v) = self.expr(e) else { return };
                        let k = match op {
                            BinOp::Lt => CmpKind::Lt,
                            BinOp::Gt => CmpKind::Gt,
                            BinOp::Le => CmpKind::Le,
                            BinOp::Ge => CmpKind::Ge,
                            BinOp::Ne => CmpKind::Ne,
                            _ => CmpKind::Eq,
                        };
                        cmp(k, load(&h), conv(v, w, sg))
                    }
                };
                cond = Some(match cond {
                    None => one,
                    Some(prev) => Ex::boolean(ExK::OrElse(Box::new(prev), Box::new(one))),
                });
            }
            let Some(cond) = cond else { continue };
            arms.push((cond, body));
        }
        Self::push(out, St::If(arms, o), span);
    }
}

/// Drops the hidden length argument of every array parameter whose routine never asks for
/// `Bound`, and gives the parameters that do keep it room for it (address, then length).
fn strip_unused_lengths(vars: &mut [Var], used: &HashSet<VarId>, fwd: &[(VarId, VarId)], funcs: &mut [Func], main: &mut Func) {
    // A length that is passed on to a routine that reads it is itself read.
    let mut used = used.clone();
    loop {
        let before = used.len();
        for &(callee, caller) in fwd {
            if used.contains(&callee) {
                used.insert(caller);
            }
        }
        if used.len() == before {
            break;
        }
    }
    for &v in &used {
        vars[v].bytes = 4;
    }
    let is_len = |p: &Place| matches!(p.base, Base::Var(v) if p.off == 2 && vars[v].by_ref && matches!(vars[v].ty, Ty::Array(..)) && !used.contains(&v));
    for f in funcs.iter_mut().chain(std::iter::once(main)) {
        strip_block(&mut f.body, &is_len);
    }
}

type LenTest<'a> = &'a dyn Fn(&Place) -> bool;

fn strip_block(b: &mut [S], is_len: LenTest) {
    for s in b {
        match &mut s.st {
            St::Assign(p, e) => {
                strip_place(p, is_len);
                strip_ex(e, is_len);
            }
            St::Add(p, _) | St::SetBit(p, _) | St::ToggleBit(p) | St::Clear(p) | St::ClearMem(p, _) | St::Direction { place: p, .. } => strip_place(p, is_len),
            St::Copy { dst, src, .. } => {
                strip_place(dst, is_len);
                strip_place(src, is_len);
            }
            St::StrSet { dst, parts, .. } => {
                strip_place(dst, is_len);
                for p in parts {
                    strip_src(p, is_len);
                }
            }
            St::Call(_, args) => strip_args(args, is_len),
            St::If(arms, other) => {
                for (c, body) in arms {
                    strip_ex(c, is_len);
                    strip_block(body, is_len);
                }
                strip_block(other, is_len);
            }
            St::While(c, body) | St::Repeat(body, c) => {
                strip_ex(c, is_len);
                strip_block(body, is_len);
            }
            St::For { var, from, limit, body, .. } => {
                strip_place(var, is_len);
                strip_ex(from, is_len);
                strip_ex(limit, is_len);
                strip_block(body, is_len);
            }
            St::Count { counter, body, step, .. } => {
                strip_place(counter, is_len);
                if let Some((p, _)) = step {
                    strip_place(p, is_len);
                }
                strip_block(body, is_len);
            }
            St::DelayUs(e) | St::DelayMs(e) => strip_ex(e, is_len),
            St::Save { body, .. } => strip_block(body, is_len),
            St::Break | St::Continue | St::Return | St::Goto(_) | St::GoSub(_) | St::SubRet | St::Label(_) | St::Asm(_) | St::Halt | St::Int { .. } => {}
            St::FlashSeek(_, _, e) => {
                if let Some(e) = e {
                    strip_ex(e, is_len);
                }
            }
        }
    }
}

fn strip_args(args: &mut Vec<(Place, Ex)>, is_len: LenTest) {
    args.retain(|(p, _)| !is_len(p));
    for (p, e) in args.iter_mut() {
        strip_place(p, is_len);
        strip_ex(e, is_len);
    }
}

fn strip_place(p: &mut Place, is_len: LenTest) {
    if let Some(i) = &mut p.idx {
        strip_ex(i, is_len);
    }
    if let Some(i) = &mut p.dbit {
        strip_ex(i, is_len);
    }
}

fn strip_ex(e: &mut Ex, is_len: LenTest) {
    match &mut e.k {
        ExK::Const(_) | ExK::FuncAddr(_) | ExK::FlashAddr(..) => {}
        ExK::Load(p) | ExK::Addr(p) => strip_place(p, is_len),
        ExK::Neg(x) | ExK::Com(x) | ExK::Conv(x) | ExK::NotB(x) | ExK::Abs(x) => strip_ex(x, is_len),
        ExK::Bin(_, a, b) | ExK::Cmp(_, a, b) | ExK::AndAlso(a, b) | ExK::OrElse(a, b) => {
            strip_ex(a, is_len);
            strip_ex(b, is_len);
        }
        ExK::Call(_, args) => strip_args(args, is_len),
        ExK::StrEq(a, b) => {
            strip_src(a, is_len);
            strip_src(b, is_len);
        }
    }
}

fn strip_src(s: &mut StrSrc, is_len: LenTest) {
    match s {
        StrSrc::Ram(p) => strip_place(p, is_len),
        StrSrc::Char(e) => strip_ex(e, is_len),
        StrSrc::Lit(_) => {}
        StrSrc::Cat { tmp, parts } => {
            strip_place(tmp, is_len);
            for p in parts {
                strip_src(p, is_len);
            }
        }
    }
}
