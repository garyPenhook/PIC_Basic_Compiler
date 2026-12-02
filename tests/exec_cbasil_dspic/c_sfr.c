#pragma config JTAGEN = ON, FWDTEN = ON_SW
unsigned int go(unsigned char a) { LATB = 0x0005; return LATB + a - 3; }
/* plain char is signed in XC-DSC (DS50003589 Table 9-1) */
signed char sc(void) { char c = 253; return c; }
float fl(float a) { return a * 2; }
/* named bits and fields of the device description, as in the XC-DSC headers: TCKPS (bits 5-4), TECS (9-8), TSIDL (13) of T1CON;
   each write keeps the other bits */
unsigned int tb(void) { T1CON = 0; T1CONbits.TCKPS = 2; T1CONbits.TECS = 3; T1CONbits.TSIDL = 1; T1CONbits.TCKPS = 1; return T1CON; }
unsigned int tr(void) { return T1CONbits.TECS + T1CONbits.TCKPS * 16 + T1CONbits.TON * 256; }
