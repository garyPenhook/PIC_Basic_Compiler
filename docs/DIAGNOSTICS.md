# Diagnostic codes

Every message carries a stable code, shown as `error[E-TYPE]` / `warning[W-NARROW]`. Tests match on
codes, not on wording. Warnings can be switched off with `#option Warn.<id> = false` (for example
`Warn.Narrow`); `#option Strict = true` turns `W-NARROW` into the error `E-NARROW`.

A message is printed as `file:line:col: error[CODE]: text`, then the source line with the word at
fault underlined, then `  = help: ...` lines (a suggested fix, such as "did you mean `counter`?")
and notes: `file:line:col: note: ...` with its own source line when the note has a place, or
`  = note: ...` when it has none (source lines are indented four spaces, so a `  = ` line is
never program text). Only the first line has the `error[` / `warning[` shape that editors
and problem matchers look for. A negative test can check the text with `' says: <text>` header lines,
each of which must appear somewhere in the output.

`basil --explain CODE` prints a code's row from this table and, for the commonest codes, a longer
explanation with a program that raises it and the corrected program (`src/explain.rs`; the test
`explain_examples` compiles both).

## Source text
| Code | Meaning |
|---|---|
| E-LEX | Bad character, unterminated string or comment, number too large |
| E-SYNTAX | The text does not match the grammar |
| E-RESERVED | A reserved word used as a name |
| E-ORDER | Headers, includes, declarations and statements out of order |
| E-PP, E-PP-ERROR | Preprocessor misuse (including a bad `#if` expression), `#error` |
| E-OPTION | Unknown `#option` or bad value |
| W-PP-WARNING | `#warning` |

## Program structure
| Code | Meaning |
|---|---|
| E-NODEVICE, E-DEVICE | No `Device`, or no description file for it / it disagrees |
| E-CLOCK | `Clock` not a positive number, two different values, or a value of 1000 or more (a speed in Hz where MHz is meant) |
| W-CLOCK | `Clock` differs from the speed `RSTOSC` starts the part at and nothing sets the oscillator (`Include "intosc"` or a write to `OSCFRQ` / `OSCCON1`); see `docs/CLOCK.md` |
| E-CONFIG | Unknown configuration setting or value, setting given twice, `MVECEN = ON` with a handler, `XINST = ON` (the extended instruction set) |
| E-INCLUDE | Module not found, include cycle, name mismatch, program included |
| E-EDATA | `EData` on a part with no data EEPROM, an offset or item outside the EEPROM, a value that is not a byte, or one byte given twice |
| W-REGNAME | A declaration reuses a device register's name and hides the register |
| E-REDECL, E-UNDECLARED, E-AMBIG, E-PRIVATE | Name clash, unknown name, same name in two modules, Private access |
| E-VIS, E-NESTED | `Public`/`Private` on a local; routine or type declared inside a routine |
| E-RAM | Global variables exceed the device's usable RAM |
| E-ROM | The program does not fit the device's program memory (the build summary shows the sizes) |
| E-RECURSION | Call cycle without `Reentrant` (D13) |
| E-FORWARD | `Declare` never defined, or a definition that differs from its `Declare` |
| E-STACK | The hardware return stack can need more levels than the device has (31 on the Q10, 127 on the PIC18-Q41, `hw_stack` in the device file): deepest call chain of the main program (library helpers included) plus one level per interrupt priority and that handler's own chain |

## Types and expressions
| Code | Meaning |
|---|---|
| E-TYPE | Wrong type for the operation or assignment |
| E-MIX | Boolean mixed with a number (D11) |
| W-NOTCMP | The left side of a comparison is an unparenthesised `Not` of an integer (`Not x = 5`): `Not` binds tighter, so it complements `x` and then compares. Write `Not (x = 5)` to negate the comparison or `(Not x) = 5` to keep the meaning. Not raised for a Boolean or a Bit, where both readings agree (`Warn.NotCmp`) |
| E-SIGN | Signed and unsigned operands that cannot be combined (D16) |
| E-CONST-EXPR, E-CONST-RANGE, E-CONST, E-CONST-ARRAY | Not constant; constant does not fit; bad constant declaration |
| E-DIM-ARRAY | An array or structure initialiser has a different number of values than the array has elements or the structure has fields |
| E-OVERLOAD | No overload of a routine accepts the arguments of a call |
| E-NARROW / W-NARROW | Value may not fit the target (error under `Strict`) |
| E-DIV0 | Constant division by zero |
| E-BOUNDS | Constant index, bit or modifier outside the object |
| E-NOMEMBER, E-NOTVALUE | No such field/modifier/register bit; a type, module or interrupt used as a value |
| E-ASSIGN, E-READONLY, E-ALIAS, E-ADDR | Bad assignment target, read-only target, bad alias or promotion, no address |
| E-DIM, E-STRUCT, E-SYMBOL | Bad `Dim`, empty structure, bad `Symbol` |
| E-BITFIELD | Bad `Bits(n)` structure field: an array of bit-fields, more than one width, or a width outside 1 to 8 |

## Statements and routines
| Code | Meaning |
|---|---|
| E-COND | Condition is not Boolean |
| E-LOOP, E-EXIT, E-LABEL | `Break`/`Continue` outside a loop, `Exit` outside a routine, missing or duplicate label |
| E-RETURN | `Return` in a routine that has no `GoSub` |
| E-FOR, E-LOOPVAR | Bad `For` variable or step; loop variable modified inside its loop |
| E-CASE-OVERLAP, E-CASE-RANGE, W-CASE-ELSE | Overlapping `Case`, empty range, `Else` that cannot run |
| E-CALL, E-ARGS, E-PARAM, E-STMT | Misused call, wrong argument count, bad parameter or argument, expression used as a statement |
| E-RESULT | `Result` outside a Function |
| W-NORESULT | Function never assigns its result |
| E-ISR-CALL, E-ISR-PRIO, E-ENABLE | Interrupt rules (D22), priorities, `Enable` of a non-interrupt |
| E-SAVE, E-ASM | Bad `Save` item, unknown register in `Asm Preserves` |
| E-EXTERN | Bad `Extern` or `Export` declaration: a parameter or result type C cannot take, a default value, `Reentrant`, `Inline` or `NoInline`, a name the generated C stub uses (`main`, `basil_…`), two `Extern`s of one C name with different types, or a 24-bit value crossing to C on the dsPIC33 (calling C, ABI.md §7) |
| E-EXPORT | A name exported twice, or both exported and declared `Extern`, or an `Export` whose C name the program already uses |
| E-PIN, W-NOPULLUP | `PinMode`, `PinSet`, `PinClear` or `PinPullup` of a pin the device does not have (constant pin number); a pull-up (`PinMode`, `PinPullup`) on a port with no `WPUx` register |
| E-UNSUPPORTED | Feature reserved but not specified (`BitOf`) or not built yet |
| E-BACKEND | Accepted by the front end but not generated by the code generator yet: a bit passed `ByRef`, a call inside the index of a bit, a String or structure function result in an `ElseIf` or `Until` condition, and similar rare forms. The compiler reports them rather than miscompiling them |
