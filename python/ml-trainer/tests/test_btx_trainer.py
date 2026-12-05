# SPDX-License-Identifier: AGPL-3.0-or-later

from pathlib import Path
import tempfile
import unittest
import numpy as np

from modelscript_trainer.btx_trainer import (
    align_btx_runnable_model,
    bmma_bitplane_matmul,
    dequantize_bipolar_1bit,
    dequantize_int4_g128,
    dequantize_ternary_158bit,
    load_btx_safetensors,
    quantize_pack_bipolar_1bit,
    quantize_pack_int4_g128,
    quantize_pack_ternary_158bit,
    train_btx_composite_l1_router,
    train_btx_expert,
)


class TestHierarchicalMultiQuantBtx(unittest.TestCase):
    def test_bmma_bitplane_matches_dequant_bipolar_and_ternary_including_zonotope_slices(self) -> None:
        rng = np.random.default_rng(7)
        w = rng.normal(0.0, 1.0, size=(16, 64)).astype(np.float32)
        # 3D Zonotope tensor: center + 3 generators = 4 slices
        z_in = rng.normal(0.0, 1.0, size=(4, 5, 64)).astype(np.float32)

        # Bipolar 1-bit
        bp = quantize_pack_bipolar_1bit(w, group_size=32)
        w_bp = dequantize_bipolar_1bit(bp["w_sign"], bp["scales"], group_size=32)
        y_ref_bp = z_in @ w_bp.T
        y_bmma_bp = bmma_bitplane_matmul(z_in, bp["w_sign"], bp["scales"], activation_planes=8, group_size=32)
        self.assertEqual(y_bmma_bp.shape, y_ref_bp.shape)
        rel_err_bp = np.linalg.norm(y_bmma_bp - y_ref_bp) / (np.linalg.norm(y_ref_bp) + 1e-6)
        self.assertLess(rel_err_bp, 0.03)

        # Ternary 1.58-bit
        tn = quantize_pack_ternary_158bit(w, group_size=32)
        w_tn = dequantize_ternary_158bit(tn["w_sign"], tn["w_mask"], tn["scales"], group_size=32)
        y_ref_tn = z_in @ w_tn.T
        y_bmma_tn = bmma_bitplane_matmul(
            z_in, tn["w_sign"], tn["scales"], w_mask=tn["w_mask"], activation_planes=8, group_size=32
        )
        rel_err_tn = np.linalg.norm(y_bmma_tn - y_ref_tn) / (np.linalg.norm(y_ref_tn) + 1e-6)
        self.assertLess(rel_err_tn, 0.03)

        # INT4-g128 round-trip accuracy
        q4 = quantize_pack_int4_g128(w, group_size=32)
        w_q4 = dequantize_int4_g128(q4["w_q4"], q4["scales"], group_size=32)
        self.assertLess(float(np.mean(np.abs(w - w_q4))), 0.25)

    def test_end_to_end_heterogeneous_btx_expert_composite_and_immutable_runnable_alignment(self) -> None:
        rng = np.random.default_rng(123)
        seed_cid = "sha256:seed06b_11111111"
        d = 32

        # Distinct domain clusters in input space
        x_cad = rng.normal(loc=1.5, scale=0.3, size=(24, d)).astype(np.float32)
        y_cad = x_cad * 0.5
        x_cfd = rng.normal(loc=-1.5, scale=0.3, size=(24, d)).astype(np.float32)
        y_cfd = -x_cfd * 0.5

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cad_expert = train_btx_expert(
                package_name="@modelscript/scad-cad",
                version="1.0.0",
                domain_id="cad.scad",
                base_seed_cid=seed_cid,
                quant_profile="bipolar-1bit",
                train_inputs=x_cad,
                train_targets=y_cad,
                out_dir=root / "cad_expert",
                hidden_dim=d,
                intermediate_dim=64,
                group_size=32,
            )
            cfd_expert = train_btx_expert(
                package_name="@modelscript/cfd-fvm",
                version="1.2.0",
                domain_id="fluid.cfd",
                base_seed_cid=seed_cid,
                quant_profile="int4-g128",
                train_inputs=x_cfd,
                train_targets=y_cfd,
                out_dir=root / "cfd_expert",
                hidden_dim=d,
                intermediate_dim=64,
                group_size=32,
            )

            # Verify SafeTensors multi-dtype preservation (U32 + F16)
            cad_tensors, cad_meta = load_btx_safetensors(cad_expert.weights_path)
            self.assertEqual(cad_meta["runnable"], "false")
            self.assertEqual(cad_tensors["expert.layers.0.ffn.up_proj.w_sign"].dtype, np.uint32)
            self.assertEqual(cad_tensors["expert.layers.0.ffn.up_proj.scales"].dtype, np.float16)

            # Train Level-1 Domain-Cluster Router on composite
            calib_x = np.concatenate([x_cad[:12], x_cfd[:12]], axis=0)
            calib_y = np.array([0] * 12 + [1] * 12, dtype=np.int64)
            composite = train_btx_composite_l1_router(
                package_name="@modelscript/aero-mech-composite",
                version="1.0.0",
                base_seed_cid=seed_cid,
                child_experts=[cad_expert, cfd_expert],
                calibration_anchors=calib_x,
                calibration_labels=calib_y,
                out_dir=root / "composite",
            )
            self.assertGreaterEqual(composite.l1_router_accuracy, 0.95)
            self.assertGreater(composite.l1_router_margin_min, 0.0)

            # Align runnable btx-model with strictly immutable upstream experts
            align_y = np.concatenate([y_cad[:12], y_cfd[:12]], axis=0)
            model = align_btx_runnable_model(
                package_name="@modelscript/propulsion-copilot",
                version="1.0.0",
                base_seed_cid=seed_cid,
                experts=[cad_expert, cfd_expert],
                align_inputs=calib_x,
                align_targets=align_y,
                align_expert_labels=calib_y,
                out_dir=root / "model",
                group_size=32,
            )
            self.assertTrue(model.runnable)
            self.assertTrue(model.immutable_verified)
            self.assertAlmostEqual(sum(model.router_utilization.values()), 1.0, places=4)

            overlay_tensors, overlay_meta = load_btx_safetensors(model.overlay_path)
            self.assertEqual(overlay_meta["runnable"], "true")
            self.assertIn("router.layers.0.root_gate.weight", overlay_tensors)
            self.assertIn("experts.0.layers.0.ffn.up_proj.scales_override", overlay_tensors)
            self.assertIn("projection_head.weight", overlay_tensors)


if __name__ == "__main__":
    unittest.main()
