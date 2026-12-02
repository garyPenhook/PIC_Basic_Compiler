' expect: T_N=3 T_L=6
' A C interrupt handler (`__attribute__((interrupt))`, named _T1Interrupt) runs on the dsPIC33 inside the Basic program.
Program T
Device = dsPIC33CK64MC105
Clock = 8
Config FWDTEN = ON_SW
CFile "c_isr.c"
Extern Sub start()
Extern Sub stop()
Extern Function count() As Word
Extern Function lastv() As Word
Dim n As Word
Dim l As Word
start()
While count() < 3
Wend
stop()
n = count()
l = lastv()
