/* A C interrupt handler on the dsPIC33, XC-DSC syntax (DS-50003589D 15.2.2, 15.3.1): _T1Interrupt fills the vector of Timer 1. */
volatile unsigned int ticks;
volatile unsigned int last;

static unsigned int twice(unsigned int x) { return x + x; }

void __attribute__((interrupt, no_auto_psv)) _T1Interrupt(void)
{
    IFS0 &= ~0x0002;            /* T1IF */
    ticks++;
    last = twice(ticks);        /* a routine only the handler calls */
    if (ticks == 3) T1CON = 0;  /* the third tick stops the timer, so the totals do not depend on timing */
}

void start(void)
{
    PR1 = 100;
    T1CON = 0;
    IFS0 &= ~0x0002;
    IEC0 |= 0x0002;             /* T1IE */
    INTCON2 |= 0x8000;          /* GIE, as the Basic program's Enable does */
    T1CON |= 0x8000;            /* TON */
}

unsigned int count(void) { return ticks; }
unsigned int lastv(void) { return last; }
void stop(void) { T1CON = 0; IEC0 &= ~0x0002; }
