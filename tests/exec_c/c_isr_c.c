#include <xc.h>
/* The handler is written in C: it runs in the Basic program's image, saves what it touches, and calls a helper. */
volatile unsigned int ticks;
static unsigned int twice(unsigned int x) { return x + x; }
void __interrupt() isr(void)
{
    if (PIE0bits.TMR0IE && PIR0bits.TMR0IF) {
        PIR0bits.TMR0IF = 0;
        ticks = twice(ticks / 2 + 1);
    }
}
unsigned int wait_ticks(unsigned char n)
{
    unsigned char k;
    PIE0bits.TMR0IE = 1;
    INTCONbits.PEIE = 1;
    INTCONbits.GIE = 1;
    for (k = 0; k < n; k++) {
        PIR0bits.TMR0IF = 1;
        while (PIR0bits.TMR0IF) ;
    }
    INTCONbits.GIE = 0;
    return ticks;
}
