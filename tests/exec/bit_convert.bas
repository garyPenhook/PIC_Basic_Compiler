' expect: T_R1=0 T_R2=1 T_R3=1 T_R4=0 T_R5=1 T_R6=0 T_R7=1 T_R8=7 T_R9=2 T_R10=1
' Bit(x) of a run-time number keeps its low bit, as the other integer conversions keep the low bits and as a plain
' store into a Bit does: of a Byte, a Word, a signed Integer and a LongInt; inside an expression, in a condition
' through Boolean, stored into a Bits(1) field and passed to a Bit parameter.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Structure S
    Run As Bits(1)
    Mode As Bits(3)
End Structure
Dim x As Byte
Dim w As Word
Dim i As Integer
Dim l As LongInt
Dim bt As Bit
Dim st As S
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

Function Twice(b As Bit) As Byte
    Twice = b + b
End Function

x = 6
w = $0103
i = -1
l = $10000
bt = Bit(x)
r1 = bt
r2 = Bit(x + 1)
r3 = Bit(w)
r4 = Bit(w + 1)
r5 = Bit(i)
r6 = Bit(l)
r7 = Bit(x) + Bit(w)
st.Mode = 7
st.Run = Bit(x + 1)
r8 = st.Mode
r9 = Twice(Bit(w))
r10 = 0
If Boolean(Bit(w)) Then
    r10 = 1
End If
End
