; z3 proofs/RecordPublication.smt2  => sat, unsat, unsat, sat, unsat, unsat
; Pointwise abstraction of mergeRecords. 'changed' includes both revision
; and entry comparisons. An update on another key is Keep here.
(declare-datatype Entry ((Absent) (Passed) (Failed)))
(declare-datatype Action ((Keep) (Drop) (Pass) (Fail) (BorrowFail)))
(declare-const current Entry)
(declare-const invalid Bool)
(declare-const changed Bool)
(declare-const action Action)
(define-fun valid ((e Entry) (i Bool)) Bool (or (= e Absent) (not i)))
(define-fun drop () Bool
  (and (= action Drop) (not (and changed (= current Failed)))))
(define-fun write () Bool
  (or (= action Fail) (and (or (= action Pass) (= action BorrowFail)) (not changed))))
(define-fun result () Entry
  (ite drop Absent (ite write (ite (= action Pass) Passed Failed) current)))
(define-fun marked () Bool (ite drop true (ite write false invalid)))

; Without the parser check an untouched key can retain both flags.
(push)
(assert (and (= current Passed) invalid (= action Keep) (not (valid result marked))))
(check-sat)
(pop)

; Induction step for each key, starting from an empty or validated map.
(assert (valid current invalid))
(push)
(assert (not (valid result marked)))
(check-sat)
(pop)

; Frame, preservation of concurrent failures, and precedence of fresh failures.
(push)
(assert (or
  (and (= action Keep) (or (distinct current result) (distinct invalid marked)))
  (and changed (= current Failed) (distinct result Failed))
  (and (= action Fail) (distinct result Failed))
  (and changed (= action Pass) (or (distinct current result) (distinct invalid marked)))))
(check-sat)
(pop)

; History: absent at open -> another writer drops -> marker disappears.
; The comparison sees the initial state again and permits a delayed pass.
(push)
(assert (and (= current Absent) (not invalid) (not changed)
             (= action Pass) (= result Passed)))
(check-sat)
(pop)

; A borrowed failure must preserve both fields on a conflict.
(push)
(assert (and changed (= action BorrowFail)
             (or (distinct result current) (distinct marked invalid))))
(check-sat)
(pop)

; changedDuringRun: arbitrary key, optional hashes encoded as integers.
; 0 = absent from map, 1 = 'missing', other values = all other strings.
(declare-const a Int)
(declare-const b Int)
(define-fun old () Bool
  (or (and (distinct a 0) (distinct a b)) (and (distinct b 0) (= a 0))))
(define-fun new () Bool
  (and (or (distinct a 0) (and (distinct b 0) (= a 0))) (distinct a b)))
(assert (distinct old new))
(check-sat)
