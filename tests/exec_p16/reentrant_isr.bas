' expect: RI_DEEP=100 RI_FIBV=144 RI_HITS=300 RI_GIE=1 RI_OK=1
' Recursion while interrupts run. A recursive routine moves its return address between the hardware stack and the
' software stack with GIE clear (the enhanced mid-range core moves STKPTR for it, DS40002343F p.52-53): an interrupt
' must never land in between, every interrupt must still be taken, and GIE must be set again afterwards. Depth(100)
' goes far past the 16 levels of the hardware stack, which now holds only one level of each routine at a time.
Program Ri
Device = 16F17146
Clock = 32
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_32MHz, WDTE = OFF, LVP = ON
Dim T0If As PIR0.5
Dim T0Ie As PIE0.5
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
        TMR0H = 200 + (hits And 31)
    Else
        T0CON0 = 0
    End If
End Interrupt

T0Ie = 1
Enable(Tick)
T0CON1 = 65
T0CON0 = 128
ok = 1
' Keep recursing until the handler has stopped the timer, checking every result.
While T0CON0 <> 0
    deep = Depth(100)
    fibv = Fib(12)
    If deep <> 100 Then
        ok = 0
    End If
    If fibv <> 144 Then
        ok = 0
    End If
Wend
gie = INTCON.7
Disable(Tick)
