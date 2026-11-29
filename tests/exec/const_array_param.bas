' expect: CAP_R1=1000 CAP_R2=24 CAP_R3=200 CAP_R4=4 CAP_R5=4 CAP_R6=2 CAP_R7=60 CAP_R8=3 CAP_R9=9 CAP_R10=24 CAP_R11=230
' Constant arrays passed ByRefConst are read in program memory, not through a RAM copy (0.1.308): SumW is called with
' two tables, which are merged into one, and First and Twice take tables that merge already moved; Pick and Len1 take
' Byte tables, Len1 through Bound. SumB is also called with a RAM array, so B2 keeps its copy for it. T2 is also read
' directly after the merge. -O0 builds keep the copies and must give the same values.
Program Cap
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Const T1(4) As Word = (100, 200, 300, 400)
Const T2(3) As Word = (7, 8, 9)
Const B1(5) As Byte = (1, 2, 3, 4, 5)
Const B2(3) As Byte = (10, 20, 30)
Dim ram(3) As Byte
Dim k As Byte
Dim r1 As Word
Dim r2 As Word
Dim r3 As Word
Dim r4 As Byte
Dim r5 As Word
Dim r6 As Word
Dim r7 As Word
Dim r8 As Word
Dim r9 As Word
Dim r10 As Word
Dim r11 As Word

Function SumW(ByRefConst a() As Word, ByVal n As Byte) As Word
    Dim i As Byte
    Result = 0
    i = 0
    While i < n
        Result = Result + a(i)
        Inc(i)
    Wend
End Function

Function First(ByRefConst a() As Word) As Word
    Result = a(1)
End Function

' T2 and B2 together: two tables at once, one of them already moved by the merge for SumW.
Function Twice(ByRefConst a() As Word, ByRefConst b() As Byte) As Word
    Result = a(0) + a(1) + a(2) + b(0) + b(1) + b(2)
End Function

Function Pick(ByRefConst b() As Byte, ByVal i As Byte) As Byte
    Result = b(i)
End Function

Function Len1(ByRefConst b() As Byte) As Word
    Result = Bound(b)
End Function

Function SumB(ByRefConst b() As Byte, ByVal n As Byte) As Word
    Dim i As Byte
    Result = 0
    For i = 0 To n - 1
        Result = Result + b(i)
    Next
End Function

For k = 0 To 2
    ram(k) = 1
Next
k = ram(0) + 1
r1 = SumW(T1, 4)
r2 = SumW(T2, 3)
r3 = First(T1)
r4 = Pick(B1, k + 1)
r5 = Len1(B1)
r6 = Len1(B2)
r7 = SumB(B2, 3)
r8 = SumB(ram, 3)
r9 = T2(k)
r10 = Twice(T2, B2) - 60
r11 = Twice(T1, B1) - 376
End
