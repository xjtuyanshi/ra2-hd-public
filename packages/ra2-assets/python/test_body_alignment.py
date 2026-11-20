import unittest
import numpy as np
from body_alignment import silhouette, compare

class BodyAlignmentTest(unittest.TestCase):
    def test_density_and_pivot_are_applied_without_fitting_away_a_shift(self):
        low=np.pad(np.ones((6,10)),3)
        high=np.repeat(np.repeat(low,5,0),5,1)
        a=silhouette(low,1,(8,6))
        b=silhouette(high,5,(40,30))
        self.assertEqual(compare(a,b)['verdict'],'PASS')
        self.assertEqual(a['centroid'],b['centroid'])
        shifted=silhouette(high,5,(55,30))
        self.assertEqual(compare(a,shifted)['verdict'],'FAIL')
        self.assertAlmostEqual(compare(a,shifted)['centroid_delta'][0],-3)

    def test_wide_body_fails_even_with_the_same_centroid(self):
        a=silhouette(np.pad(np.ones((6,10)),3),1,(8,6))
        b=silhouette(np.pad(np.ones((6,14)),3),1,(10,6))
        r=compare(a,b)
        self.assertEqual(r['centroid_error'],0)
        self.assertEqual(r['verdict'],'FAIL')
        self.assertAlmostEqual(r['extent_delta_fraction'][0],.4)

    def test_empty_nonfinite_and_clipped_references_do_not_pass(self):
        for a in [np.zeros((6,6)),np.full((6,6),float('nan'))]:
            with self.assertRaises(ValueError):silhouette(a,1,(3,3))
        a=silhouette(np.ones((6,6)),1,(3,3))
        self.assertEqual(compare(a,a)['verdict'],'FAIL')

if __name__=='__main__':unittest.main()
