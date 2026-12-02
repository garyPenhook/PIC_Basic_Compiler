#pragma config JTAGEN = ON, FWDTEN = ON_SW
unsigned int go(unsigned char a) { LATB = 0x0005; return LATB + a - 3; }
/* plain char is signed in XC-DSC (DS50003589 Table 9-1) */
signed char sc(void) { char c = 253; return c; }
float fl(float a) { return a * 2; }
