/* A C interrupt handler on the dsPIC33, XC-DSC syntax (DS-50003589D 15.2.2, 15.3.1): _T1Interrupt fills the vector of Timer 1.
   GIE is 1 after a Reset (DS70005399D Register 7-4), so the handler runs once T1IE is set; the C file does not touch it.
   The registers' bits are named as in the XC-DSC headers (IFS0bits.T1IF), from the device description. */
volatile unsigned int ticks;
volatile unsigned int last;

static unsigned int twice(unsigned int x) { return x + x; }

void __attribute__((interrupt, no_auto_psv)) _T1Interrupt(void)
{
    IFS0bits.T1IF = 0;
    ticks++;
    last = twice(ticks);        /* a routine only the handler calls */
    if (ticks == 3) T1CON = 0;  /* the third tick stops the timer, so the totals do not depend on timing */
}

void start(void)
{
    PR1 = 100;
    T1CON = 0;
    IFS0bits.T1IF = 0;
    IEC0bits.T1IE = 1;
    T1CONbits.TON = 1;
}

unsigned int count(void) { return ticks; }
unsigned int lastv(void) { return last; }
void stop(void) { T1CON = 0; IEC0bits.T1IE = 0; }
