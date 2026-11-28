' expect: T_R=6 T_S=10 T_R1=6 T_R2=10
' Routines an Asm block also calls keep their parameters: every BASIC call passes 3, but the block
' stores 5, so the parameter must not be folded into the routine (opt::propagate_params).
Program T
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Dim r, s, acc, r1, r2 As Byte
Function Twice(ByVal a As Byte) As Byte
    Result = a + a
End Function
Sub Double(ByVal a As Byte)
    acc = a + a
End Sub
r = Twice(3)
Asm
    movlw 5
    movlb T_TWICE__A >> 8
    movwf T_TWICE__A, b
    call T_TWICE
    movlb T_TWICE__RESULT >> 8
    movf T_TWICE__RESULT, w, b
    movwf T_S, c
End Asm
Double(3)
r1 = acc
Asm
    movlw 5
    movlb T_DOUBLE__A >> 8
    movwf T_DOUBLE__A, b
    call T_DOUBLE
End Asm
r2 = acc
