' expect: T_V=4322 T_S=60 T_PZ=201241 T_N=3 T_T=34
' ByRefConst arrays, structures and strings cross to C as `const T *`; C also passes a flash table to its own const routine.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF
CFile "c_const.c"
Structure Pt
    X As Word
    Y As Byte
    Z As LongWord
End Structure
Extern Function sumc(ByRefConst a() As Byte, n As Byte) As Word
Extern Function ptsum(ByRefConst p As Pt) As LongWord
Extern Function count_a(ByRefConst s As String(16)) As Byte
Extern Function sumtbl() As Word
Extern Function viabasic() As Word
Dim v As Word
Dim bytes(3) As Byte
Export Function rd(ByRefConst p As Pt) As Word
    Result = p.X
End Function
Dim p As Pt
Dim s As Word
Dim pz As LongWord
Dim n As Byte
Dim t As Word
Dim txt As String(16)
v = viabasic()
bytes(0) = 10
bytes(1) = 20
bytes(2) = 30
s = sumc(bytes, 3)
p.X = 1000
p.Y = 1
p.Z = 200240
pz = ptsum(p)
txt = "banana"
n = count_a(txt)
t = sumtbl()
