' expect: T_R=7
' The Basic program sets the oscillator; the C file's `#pragma config` sets the watchdog and the low-voltage-programming bit.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ
CFile "c_config.c"
Extern Function seven() As Byte
Dim r As Byte
r = seven()
