' expect: T_W1=65535 T_W2=65535 T_W3=65280 T_L1=4294967040 T_I1=-5 T_B1=255 T_C1=1
' expect: T_D1=65535 T_D2=65535 T_D3=65535 T_D4=65535 T_D5=65535 T_D6=65535 T_D7=-1 T_D8=255 T_D9=255
' expect: T_E1=1 T_E2=0 T_E3=2 T_E4=4095
' `Not` of a constant is worked out at the width the expression is evaluated at (D16), as it is for a variable:
' `w = Not 0` in a Word is $FFFF, not the $00FF of a Byte complement widened afterwards. The same in a typed Const,
' a Const array or Table, an initial value (variable or structure), a default value, a comparison and a Case value.
' An untyped Const has its own type (Byte here), and a conversion starts its own width, as `Word(Not z)` does.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Structure P
    a As Word
    b As Byte
End Structure
Const M As Word = Not 0
Const Tb(2) As Word = (Not 0, 1)
Const Tt(2) As Word = Table(i, Not i)
Const U = Not 0
Const MI As Integer = Not 0
Dim z As Byte
Dim k As Byte
Dim w As Word
Dim w1 As Word
Dim w2 As Word
Dim w3 As Word
Dim l1 As LongWord
Dim i1 As Integer
Dim b1 As Byte
Dim c1 As Byte
Dim init As Word = Not 0
Volatile Dim pp As P = (Not 0, 7)
Dim d1 As Word
Dim d2 As Word
Dim d3 As Word
Dim d4 As Word
Dim d5 As Word
Dim d6 As Word
Dim d7 As Integer
Dim d8 As Word
Dim d9 As Word
Dim e1 As Byte
Dim e2 As Byte
Dim e3 As Byte
Dim e4 As Word
Sub Put(ByVal x As Word = Not 0)
    d4 = x
End Sub
z = 0
w1 = Not 0
w2 = Not z
w3 = Not $FF
l1 = Not $FF
i1 = Not 5 + 1
b1 = Not 0
c1 = 0
If w2 = Not 0 Then
    c1 = 1
End If
k = 0
d1 = M
d2 = Tb(k)
d3 = Tt(k)
Put()
d5 = init
d6 = pp.a
d7 = MI
d8 = U
d9 = Word(Not 0)
e1 = 0
If Not 0 = $FFFF Then
    e1 = 1
End If
e2 = 0
If Not 0 <> 255 Then
    e2 = 1
End If
w = $FFFF
Select w
    Case Not 0
        e3 = 2
    Case Else
        e3 = 3
End Select
e4 = (Not 0) >> 4
End
