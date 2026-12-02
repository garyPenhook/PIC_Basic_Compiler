' expect: T_R=10 T_OK=1
' The interrupt routine is in the C file (`__interrupt`); the Basic program calls the routine that enables it.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
CFile "c_isr_c.c"
Extern Function wait_ticks(n As Byte) As Word
Dim r As Word
Dim ok As Byte
r = wait_ticks(5)
If r = 10 Then
    ok = 1
End If
