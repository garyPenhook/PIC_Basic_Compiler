' expect: ISRTR_TRAPS=2 ISRTR_SEEN=1 ISRTR_AFTER=0
' A trap handler: setting INTCON2.SWTRAP raises the software generated hard trap, vector HardTrapError, flag INTCON4.SGHT
' (DS70005399D Table 7-1, p.84; Registers 7-4 and 7-6). The handler clears both, so each request is taken once.
Program Isrtr
Device = dsPIC33CK64MC105
Clock = 8
Config FWDTEN = ON_SW

Volatile Dim traps As Word
Dim seen As Byte
Dim after As Byte

Interrupt HardTrapError()
    seen = INTCON4.SGHT
    INTCON4.SGHT = 0
    INTCON2.SWTRAP = 0
    Inc(traps)
End Interrupt

INTCON2.SWTRAP = 1
INTCON2.SWTRAP = 1
after = INTCON4.SGHT + INTCON2.SWTRAP
Terminate
