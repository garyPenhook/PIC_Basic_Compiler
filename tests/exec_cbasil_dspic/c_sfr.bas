' expect: T_R=5 T_S=-3 T_F=1077936128 T_B=8976 T_T=19
' The C file runs on the dsPIC33 inside the Basic program: a 16-bit SFR by name, its named bits and fields
' (T1CONbits.TCKPS), signed plain char, and `#pragma config`.
Program T
Device = dsPIC33CK64MC105
Clock = 8
Config FWDTEN = ON_SW
CFile "c_sfr.c"
Extern Function go(a As Byte) As Word
Extern Function sc() As ShortInt
Extern Function fl(a As Float) As Float
Extern Function tb() As Word
Extern Function tr() As Word
Dim r As Word
Dim s As ShortInt
Dim f As Float
Dim b As Word
Dim t As Word
r = go(3)
s = sc()
f = fl(1.5)
b = tb()
t = tr()
