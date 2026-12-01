' expect: SO_OVF=1 SO_DONE=1
' A recursion deeper than the software stack does not run over other data: the routine's entry check sets the
' stack-overflow flag (PCON0 bit 7, STKOVF) and executes RESET, as a hardware-stack overflow does with STVREN set.
' After the restart the flag is still set and the program reports it.
Program So
Device = 16F17146
Clock = 32
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_32MHz, WDTE = OFF, LVP = ON
Dim ovf As Byte
Dim done As Byte

Reentrant Function Down(ByVal n As Word) As Word
    Result = Down(n + 1) + 1
End Function

If PCON0.7 = 1 Then
    ovf = 1
    done = 1
Else
    done = Byte(Down(1))
End If
