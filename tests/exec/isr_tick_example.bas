' expect: TICK_TICKS=10
' cycles: 630000 660000
' devices: 18F27Q10
' The worked interrupt example of the manual (Interrupts): a Timer0 tick every 4 ms, a Volatile counter, ten periods.
Program Tick
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON

Volatile Dim ticks As Byte          ' shared with the handler: Volatile

Interrupt Timer0Tick()
    PIR0.TMR0IF = 0                 ' clear the source's flag first
    Inc(ticks)
    If ticks = 10 Then
        T0CON0.T0EN = 0             ' stop the timer after ten periods
    End If
End Interrupt

T0CON1 = $48                        ' clock FOSC/4 (T0CS = 010), prescaler 1:256 (T0CKPS = 1000)
TMR0H = 249                         ' 8-bit mode: TMR0L counts 0..249, so a period is 250 counts = 4 ms at 64 MHz
PIR0.TMR0IF = 0                     ' 1. no stale request
PIE0.TMR0IE = 1                     ' 2. this source may interrupt
T0CON0 = $80                        ' 3. T0EN = 1, 8-bit mode, postscaler 1:1
Enable(Timer0Tick)                  ' 4. attach the handler, set the global enables
While ticks < 10
Wend
Disable(Timer0Tick)
