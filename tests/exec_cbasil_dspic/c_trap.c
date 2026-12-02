/* A C trap handler on the dsPIC33: setting INTCON2.SWTRAP raises the software generated hard trap, whose vector is
   _HardTrapError and whose flag is INTCON4.SGHT (DS70005399D Table 7-1, p.84; Registers 7-4 and 7-6). The handler clears
   both, so the trap is taken once per request and the program carries on after it. `shadow` is accepted: the handler
   saves its registers on the stack either way. */
volatile unsigned int traps;
volatile unsigned int flags;

void __attribute__((interrupt, shadow, no_auto_psv)) _HardTrapError(void)
{
    flags = INTCON4;            /* SGHT, read before it is cleared: 1 */
    INTCON4bits.SGHT = 0;
    INTCON2bits.SWTRAP = 0;
    traps++;
}

void fire(void) { INTCON2bits.SWTRAP = 1; }
unsigned int count(void) { return traps; }
unsigned int seen(void) { return flags; }
unsigned int after(void) { return INTCON4 | (INTCON2 & 0x2000); }
