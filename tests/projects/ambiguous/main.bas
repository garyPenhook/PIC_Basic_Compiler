' expect: E-AMBIG
' says: `Value` is declared in several included modules (M1, M2); qualify it, e.g. `M1.Value`
Program Main
Device = 18F27Q10
Include "M1"
Include "M2"
Dim b As Byte
b = Value
b = M1.Value + M2.Value
