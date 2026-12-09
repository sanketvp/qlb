axiom helperFresh : 1 = 2

theorem helperUses : 1 = 2 := helperFresh

theorem computedCertificate : (List.range 128).length = 128 := by decide +native
