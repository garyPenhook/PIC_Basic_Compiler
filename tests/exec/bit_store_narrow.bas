' expect: T_R1=0 T_R2=1 T_R3=0 T_R4=1 T_R5=0 T_R6=1 T_R7=0 T_R8=0 T_R9=8 T_R10=0
' A number stored in a Bit keeps its low bit, as a wider value stored in a Bits(n) field or a smaller integer is cut:
' the same for a Bit variable, a Bits(1) field, a register bit, a bit of a variable and an element of a packed Bit array,
' optimised or not; a neighbouring bit or field is not touched.
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Structure S
    Run As Bits(1)
    Mode As Bits(3)
End Structure
Dim x As Byte
Dim y As Byte
Dim i As Byte
Dim bt As Bit
Dim st As S
Dim v As Byte
Dim bits(10) As Bit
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
x = 2
y = 3
i = 4
bt = x
r1 = bt
bt = y
r2 = bt
st.Mode = 0
st.Run = x
r3 = st.Run
st.Run = y
r4 = st.Run
LATA.0 = x
r5 = LATA.0
LATA.0 = y
r6 = LATA.0
v = 0
v.0 = x
r7 = v
r8 = st.Mode
v = 0
v.3 = y
r9 = v
bits(i) = x
r10 = bits(5)
End
