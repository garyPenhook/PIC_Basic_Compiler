' expect: SZ_Q1=-1 SZ_R1=-7 SZ_Q2=-1 SZ_R2=7 SZ_Q3=-1 SZ_R3=-6 SZ_Q4=-1 SZ_R4=6 SZ_Q5=-1 SZ_R5=-100000 SZ_Q6=-1 SZ_R6=100000 SZ_Q7=-128 SZ_Q8=-128 SZ_Q9=-32768 SZ_Q10=-2147483648 SZ_Q11=-3 SZ_R11=-1
' A signed divide by zero gives -1 (all ones) and the dividend as the remainder, whatever the dividend's sign (D31).
' The largest negative value divided by 1 or -1 keeps its value.
Program SZ
Device = 18F27Q10
Clock = 64
Config FEXTOSC = OFF, RSTOSC = HFINTOSC_64MHZ, WDTE = OFF, LVP = ON
Volatile Dim sa, sb, q1, r1, q2, r2, q7, q8 As ShortInt
Volatile Dim ia, ib, q3, r3, q4, r4, q9, q11, r11 As Integer
Volatile Dim la, lb, q5, r5, q6, r6, q10 As LongInt
sb = 0
sa = -7
q1 = sa / sb
r1 = sa Mod sb
sa = 7
q2 = sa / sb
r2 = sa Mod sb
ib = 0
ia = -6
q3 = ia / ib
r3 = ia Mod ib
ia = 6
q4 = ia / ib
r4 = ia Mod ib
lb = 0
la = -100000
q5 = la / lb
r5 = la Mod lb
la = 100000
q6 = la / lb
r6 = la Mod lb
sa = -128
sb = 1
q7 = sa / sb
sb = -1
q8 = sa / sb
ia = -32768
ib = 1
q9 = ia / ib
la = -2147483648
lb = 1
q10 = la / lb
ia = -7
ib = 2
q11 = ia / ib
r11 = ia Mod ib
