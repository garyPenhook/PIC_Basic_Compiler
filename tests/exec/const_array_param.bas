' expect: CAP_R1=1000 CAP_R2=24 CAP_R3=200 CAP_R4=4 CAP_R5=4 CAP_R6=2 CAP_R7=60 CAP_R8=3 CAP_R9=9 CAP_R10=24 CAP_R11=230 CAP_R12=3 CAP_R13=134 CAP_R14=134
' Constant arrays passed ByRefConst are read in program memory, not through a RAM copy (0.1.308): SumW is called with
' two tables, which are merged into one, and First and Twice take tables that merge already moved; Pick and Len1 take
' Byte tables, Len1 through Bound. SumB is also called with a RAM array, so B2 keeps its copy for it. T2 is also read
' directly after the merge. Pick also takes B3 (300 bytes), so B1 and B3 merge into a table over 256 bytes;
' B1(k) read directly must still take the short PIC18 TBLPTR path, which goes by the 5 bytes of B1 (0.1.309).
' -O0 builds keep the copies and must give the same values.
Program Cap
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Const T1(4) As Word = (100, 200, 300, 400)
Const T2(3) As Word = (7, 8, 9)
Const B1(5) As Byte = (1, 2, 3, 4, 5)
Const B3(300) As Byte = ( _
    0, 7, 14, 21, 28, 35, 42, 49, 56, 63, 70, 77, 84, 91, 98, 105, 112, 119, 126, 133, 140, 147, 154, 161, 168, 175, 182, 189, 196, 203, _
    210, 217, 224, 231, 238, 245, 252, 3, 10, 17, 24, 31, 38, 45, 52, 59, 66, 73, 80, 87, 94, 101, 108, 115, 122, 129, 136, 143, 150, 157, _
    164, 171, 178, 185, 192, 199, 206, 213, 220, 227, 234, 241, 248, 255, 6, 13, 20, 27, 34, 41, 48, 55, 62, 69, 76, 83, 90, 97, 104, 111, _
    118, 125, 132, 139, 146, 153, 160, 167, 174, 181, 188, 195, 202, 209, 216, 223, 230, 237, 244, 251, 2, 9, 16, 23, 30, 37, 44, 51, 58, 65, _
    72, 79, 86, 93, 100, 107, 114, 121, 128, 135, 142, 149, 156, 163, 170, 177, 184, 191, 198, 205, 212, 219, 226, 233, 240, 247, 254, 5, 12, 19, _
    26, 33, 40, 47, 54, 61, 68, 75, 82, 89, 96, 103, 110, 117, 124, 131, 138, 145, 152, 159, 166, 173, 180, 187, 194, 201, 208, 215, 222, 229, _
    236, 243, 250, 1, 8, 15, 22, 29, 36, 43, 50, 57, 64, 71, 78, 85, 92, 99, 106, 113, 120, 127, 134, 141, 148, 155, 162, 169, 176, 183, _
    190, 197, 204, 211, 218, 225, 232, 239, 246, 253, 4, 11, 18, 25, 32, 39, 46, 53, 60, 67, 74, 81, 88, 95, 102, 109, 116, 123, 130, 137, _
    144, 151, 158, 165, 172, 179, 186, 193, 200, 207, 214, 221, 228, 235, 242, 249, 0, 7, 14, 21, 28, 35, 42, 49, 56, 63, 70, 77, 84, 91, _
    98, 105, 112, 119, 126, 133, 140, 147, 154, 161, 168, 175, 182, 189, 196, 203, 210, 217, 224, 231, 238, 245, 252, 3, 10, 17, 24, 31, 38, 45)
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
Dim r12 As Byte
Dim r13 As Byte
Dim r14 As Byte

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
r12 = B1(k)
r13 = Pick(B3, 200 + k)
r14 = B3(k + 200)
End
