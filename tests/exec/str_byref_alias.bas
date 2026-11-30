' expect: T_R1=60 T_R2=97 T_R3=98 T_R4=0 T_R5=60 T_R6=120 T_R7=121 T_R8=0 T_R9=112 T_R10=113 T_R11=33 T_R12=0
' A String assigned through a ByRef parameter whose right side reads the same string, named as the global or through a
' second ByRef parameter, is built in a hidden copy first: written in place it would overwrite what it still has to read.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Dim g As String(10)
Dim h As String(10)
Dim k As String(10)
Dim r1 As Byte
Dim r2 As Byte
Dim r3 As Byte
Dim r4 As Byte
Dim r5 As Byte
Dim r6 As Byte
Dim r7 As Byte
Dim r8 As Byte
Dim r9 As Byte
Dim r10 As Byte
Dim r11 As Byte
Dim r12 As Byte
Sub Wrap(ByRef a As String(10))
    a = "<" + g
End Sub
Sub Wrap2(ByRef a As String(10), ByRef b As String(10))
    a = "<" + b
End Sub
Sub Bang(ByRef a As String(10))
    a = k + "!"
End Sub
g = "ab"
Wrap(g)
r1 = Byte(g(0))
r2 = Byte(g(1))
r3 = Byte(g(2))
r4 = Byte(g(3))
h = "xy"
Wrap2(h, h)
r5 = Byte(h(0))
r6 = Byte(h(1))
r7 = Byte(h(2))
r8 = Byte(h(3))
k = "pq"
Bang(k)
r9 = Byte(k(0))
r10 = Byte(k(1))
r11 = Byte(k(2))
r12 = Byte(k(3))
End
