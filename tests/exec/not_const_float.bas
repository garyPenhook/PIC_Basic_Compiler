' expect: T_A=255 T_B=255 T_C=255 T_D=1 T_E=1 T_H=1 T_K=1 T_M=1 T_N=1
' An integer `Not` constant next to a Float is worked out as a variable is: stored into a Float at its own width
' (`f = Not 0` is 255, as `Not z` of a Byte is), compared with a Float at 32 bits by its own signedness
' (`1000.0 < Not 0` holds, as `g < Not z` does; `Not` of a ShortInt 0 is -1).
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Const KF As Float = Not 0
Const SN As ShortInt = 0
Dim z As Byte
Dim sv As ShortInt
Dim f As Float
Dim g As Float
Dim a As LongWord
Dim b As LongWord
Dim c As LongWord
Dim d As Byte
Dim e As Byte
Dim h As Byte
Dim k As Byte
Dim m As Byte
Dim n As Byte
Dim w As Word
z = 0
sv = 0
f = Not 0
a = LongWord(f)
g = Not z
b = LongWord(g)
c = LongWord(KF)
d = 0
If 1000.0 < Not 0 Then
    d = 1
End If
g = 1000.0
e = 0
If g < Not 0 Then
    e = 1
End If
h = 0
If g < Not z Then
    h = 1
End If
w = 0
k = 0
If g < Not w Then
    k = 1
End If
m = 0
If g > Not sv Then
    m = 1
End If
n = 0
If 1000.0 > Not SN Then
    n = 1
End If
