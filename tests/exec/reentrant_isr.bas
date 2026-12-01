' expect: RI_DEEP=200 RI_FIBV=144 RI_HITS=300 RI_GIE=1 RI_OK=1
' Recursion while interrupts run. A recursive routine moves its return address between the hardware stack and the
' software stack with GIE clear, as the data sheet requires (DS40002043F p.110): an interrupt must never land in
' between, every interrupt must still be taken, and GIE must be set again afterwards. Depth(200) goes far past the
' 31 levels of the hardware stack, which now holds only one level of each routine at a time.
Program Ri
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
#if _has(PIR3.TMR0IF)
Dim T0If As PIR3.7
Dim T0Ie As PIE3.7
#else
Dim T0If As PIR0.5
Dim T0Ie As PIE0.5
#endif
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
    deep = Depth(200)
    fibv = Fib(12)
    If deep <> 200 Then
        ok = 0
    End If
    If fibv <> 144 Then
        ok = 0
    End If
Wend
#if _has(INTCON0.GIE)
gie = INTCON0.7
#else
gie = INTCON.7
#endif
Disable(Tick)
