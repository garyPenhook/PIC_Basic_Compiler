' expect: RI_DEEP=200 RI_FIBV=144 RI_HITS=300 RI_GIE=1 RI_OK=1
' Recursion while interrupts run. A recursive routine moves its return address between the hardware stack and the
' software stack with GIE clear, as the data sheet requires (DS40002043F p.110): an interrupt must never land in
' between, every interrupt must still be taken, and GIE must be set again afterwards. Depth(200) goes far past the
' 31 levels of the hardware stack, which now holds only one level of each routine at a time.
' PIC18(L)F2x/4xK22 version: TMR0IF/TMR0IE are INTCON bits 2 and 5 and Timer0 is reloaded through TMR0L, as in
' tests/exec_k22/isr_single.bas. T0CON = 192: on, 8-bit, FOSC/4, 1:2.
Program Ri
Device = 18F25K22
Clock = 64
Config FOSC = ECHPIO6, WDTEN = OFF, LVP = ON
Dim T0If As INTCON.2
Dim T0Ie As INTCON.5
Dim deep As Word
Dim fibv As Word
Dim hits As Word
Dim gie As Byte
Dim ok As Byte
Dim i As Byte

Reentrant Function Depth(ByVal n As Word) As Word
    If n = 0 Then
        Result = 0
    Else
        Result = Depth(n - 1) + 1
    End If
End Function

Reentrant Function Fib(ByVal n As Byte) As Word
    Dim t As Word
    If n < 2 Then
        Result = n
    Else
        t = Fib(n - 1)
        Result = t + Fib(n - 2)
    End If
End Function

Interrupt Tick()
    T0If = 0
    Inc(hits)
    If hits < 300 Then
        TMR0L = 55 - (hits And 31)
    Else
        T0CON = 0
    End If
End Interrupt

T0Ie = 1
Enable(Tick)
T0CON = 192
ok = 1
' Keep recursing until the handler has stopped the timer, checking every result.
While T0CON <> 0
    deep = Depth(200)
    fibv = Fib(12)
    If deep <> 200 Then
        ok = 0
    End If
    If fibv <> 144 Then
        ok = 0
    End If
Wend
gie = INTCON.7
Disable(Tick)
