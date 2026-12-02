' expect: T_N=2 T_S=1 T_A=0
' A C trap handler (`_HardTrapError`) runs on the dsPIC33 inside the Basic program: each software trap is taken once.
Program T
Device = dsPIC33CK64MC105
Clock = 8
Config FWDTEN = ON_SW
CFile "c_trap.c"
Extern Sub fire()
Extern Function count() As Word
Extern Function seen() As Word
Extern Function after() As Word
Dim n As Word
Dim s As Word
Dim a As Word
fire()
fire()
n = count()
s = seen()
a = after()
