# Tests of the Python tools and their equivalent

Written by `npm run test-map`. 431 Python tests, 423 ported, 8 without an equivalent.

## dvac-metadata

| Python class | Python test | dvac |
|---|---|---|
| TestValidate | test_samples_are_valid | `metadata/validate.test.ts`, same name |
| TestValidate | test_wrong_table_prefix | `metadata/validate.test.ts`, same name |
| TestValidate | test_naming_conventions_are_not_enforced | `metadata/validate.test.ts`, same name |
| TestValidate | test_scope_must_start_with_the_prefix | `metadata/validate.test.ts`, same name |
| TestValidate | test_missing_choice_reference | `metadata/validate.test.ts`, same name |
| TestValidate | test_two_primary_columns | `metadata/validate.test.ts`, same name |
| TestValidate | test_key_must_match_file_name | `metadata/validate.test.ts`, same name |
| TestValidate | test_lookup_requires_cascade | `metadata/validate.test.ts`, same name |
| TestValidate | test_on_delete_is_rejected_with_migration | `metadata/validate.test.ts`, same name |
| TestValidate | test_custom_cascade_mapping_is_valid | `metadata/validate.test.ts`, same name |
| TestValidate | test_invalid_cascade_values | `metadata/validate.test.ts`, same name |
| TestValidate | test_parental_delete_warns | `metadata/validate.test.ts`, same name |
| TestValidate | test_two_parental_relationships_are_rejected | `metadata/validate.test.ts`, same name |
| TestValidate | test_money_precision_needs_fixed_source | `metadata/validate.test.ts`, same name |
| TestValidate | test_boolean_labels_are_valid | `metadata/validate.test.ts`, same name |
| TestValidate | test_display_applies_to_datetime_only | `metadata/validate.test.ts`, same name |
| TestValidate | test_two_primary_images_are_rejected | `metadata/validate.test.ts`, same name |
| TestValidate | test_primary_image_false_is_rejected | `metadata/validate.test.ts`, same name |
| TestValidate | test_active_on_org_owned_table_warns | `metadata/validate.test.ts`, same name |
| TestValidate | test_attribute_not_applicable | `metadata/validate.test.ts`, same name |
| TestDiff | test_empty_server_creates_everything | `metadata/diff.test.ts`, same name |
| TestDiff | test_identical_server_has_no_changes | `metadata/diff.test.ts`, same name |
| TestDiff | test_label_change_is_an_update_with_before_after | `metadata/diff.test.ts`, same name |
| TestDiff | test_new_option_is_created | `metadata/diff.test.ts`, same name |
| TestDiff | test_type_change_is_blocked | `metadata/diff.test.ts`, same name |
| TestDiff | test_ownership_change_is_blocked | `metadata/diff.test.ts`, same name |
| TestDiff | test_server_only_components_are_unmanaged | `metadata/diff.test.ts`, same name |
| TestDiff | test_cascade_change_updates_relationship | `metadata/diff.test.ts`, same name |
| TestDiff | test_mapping_equal_to_preset_has_no_changes | `metadata/diff.test.ts`, same name |
| TestDiff | test_custom_cascade_changes_only_differing_actions | `metadata/diff.test.ts`, same name |
| TestDiff | test_create_lookup_shows_cascade_label | `metadata/diff.test.ts`, same name |
| TestDiff | test_missing_solution_membership_is_an_update | `metadata/diff.test.ts`, same name |
| TestDiff | test_datetime_behavior_only_from_userlocal | `metadata/diff.test.ts`, same name |
| TestColumnOptions | test_boolean_labels_diff | `metadata/diff.test.ts`, same name |
| TestColumnOptions | test_display_diff | `metadata/diff.test.ts`, same name |
| TestColumnOptions | test_primary_image_only_set_when_declared | `metadata/diff.test.ts`, same name |
| TestColumnOptions | test_payload | `metadata/diff.test.ts`, same name |
| TestColumnOptions | test_boolean_label_update_uses_update_option_value | `metadata/diff.test.ts`, same name |
| TestFormula | test_normalise_collapses_whitespace_outside_strings | `metadata/formula.test.ts`, same name |
| TestFormula | test_refs_skip_strings_and_related_columns | `metadata/formula.test.ts`, same name |
| TestFormula | test_unknown_column_in_formula | `metadata/formula.test.ts`, same name |
| TestFormula | test_result_type_is_required | `metadata/formula.test.ts`, same name |
| TestFormula | test_empty_formula | `metadata/formula.test.ts`, same name |
| TestFormula | test_required_default_primary_are_refused | `metadata/formula.test.ts`, same name |
| TestFormula | test_money_result_is_refused | `metadata/formula.test.ts`, same name |
| TestFormula | test_attributes_follow_the_result_type | `metadata/formula.test.ts`, same name |
| TestFormula | test_logical_names_must_be_lowercase | `metadata/formula.test.ts`, same name |
| TestFormula | test_self_reference_and_cycle | `metadata/formula.test.ts`, same name |
| TestFormula | test_formula_only_on_formula_type | `metadata/formula.test.ts`, same name |
| TestFormula | test_create | `metadata/formula.test.ts`, same name |
| TestFormula | test_formula_change_is_an_update | `metadata/formula.test.ts`, same name |
| TestFormula | test_whitespace_difference_is_no_change | `metadata/formula.test.ts`, same name |
| TestFormula | test_result_type_change_is_blocked | `metadata/formula.test.ts`, same name |
| TestFormula | test_simple_to_formula_is_blocked_once | `metadata/formula.test.ts`, same name |
| TestFormula | test_server_formula_is_read_and_unmanaged_when_absent | `metadata/formula.test.ts`, same name |
| TestFormula | test_apply_order | `metadata/formula.test.ts`, same name |
| TestFormula | test_payload | `metadata/formula.test.ts`, same name |
| TestFormula | test_create_posts_in_solution_and_checks_the_formula | `metadata/formula.test.ts`, same name |
| TestFormula | test_rejected_formula_fails_explicitly | `metadata/formula.test.ts`, same name |
| TestLocalization | test_label_map_is_valid | `metadata/localization.test.ts`, same name |
| TestLocalization | test_missing_translation_is_a_warning | `metadata/localization.test.ts`, same name |
| TestLocalization | test_no_translation_warning_without_languages | `metadata/localization.test.ts`, same name |
| TestLocalization | test_map_without_base_language_is_an_error | `metadata/localization.test.ts`, same name |
| TestLocalization | test_undeclared_language_warns | `metadata/localization.test.ts`, same name |
| TestLocalization | test_invalid_language_key_is_an_error | `metadata/localization.test.ts`, same name |
| TestLocalization | test_choice_label_map_is_valid | `metadata/localization.test.ts`, same name |
| TestLocalization | test_plan_with_short_and_long_lcids_is_not_stale | `metadata/localization.test.ts`, same name |
| TestLocalization | test_load_model_normalises_labels | `metadata/localization.test.ts`, same name |
| TestLocalization | test_diff_compares_declared_languages_only | `metadata/localization.test.ts`, same name |
| TestLocalization | test_payloads_write_every_language | `metadata/localization.test.ts`, same name |
| TestLocalization | test_unprovisioned_language_is_blocked | `metadata/localization.test.ts`, same name |
| TestCascade | test_api_round_trip_and_labels | `metadata/cascade.test.ts`, same name |
| TestCascade | test_parental_detection | `metadata/cascade.test.ts`, same name |
| TestCascade | test_unknown_api_value_is_kept | `metadata/cascade.test.ts`, same name |
| TestDevGuard | test_missing_env_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_stage_must_be_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_same_url_as_prod | `core/env.test.ts`, same name |
| TestDevGuard | test_valid_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_missing_inputs_lists_every_method | `core/env.test.ts`, same name |
| TestDevGuard | test_flags_without_env_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_flag_url_never_borrows_the_stage_of_env_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_environment_variables_win_over_env_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_flags_are_checked_against_prod | `core/env.test.ts`, same name |
| TestDevGuard | test_tenant_flag_overrides_env_dev | `core/env.test.ts`, same name |
| TestDevGuard | test_repo_root_falls_back_to_cwd | `core/env.test.ts`, same name |
| TestDevGuard | test_managed_solution_is_refused | `core/env.test.ts`, same name |
| TestAzToken | test_no_tenant_uses_active_account | `core/az.test.ts`, same name |
| TestAzToken | test_active_account_in_tenant_uses_tenant | `core/az.test.ts`, same name |
| TestAzToken | test_existing_session_in_other_account_is_reused | `core/az.test.ts`, same name |
| TestAzToken | test_falls_back_to_tenant_then_explains | `core/az.test.ts`, same name |
| TestApiPerformance | test_not_found_is_not_retried | `core/api.test.ts`, same name |
| TestApiPerformance | test_lock_contention_is_retried | `core/api.test.ts`, same name |
| TestApiPerformance | test_retry_after_in_seconds_or_as_a_date | `core/api.test.ts`, same name |
| TestApiPerformance | test_token_follows_a_redirect_on_the_same_origin_only | not ported: covered by the "redirects" scenario of test/equivalence, on real connections |
| TestApiPerformance | test_solution_and_consistency_headers | `core/api.test.ts`, same name |
| TestApiPerformance | test_missing_custom_table_costs_no_request | `core/api.test.ts`, same name |
| TestHook | test_ignores_other_files | `hook.test.ts`, same name |
| TestHook | test_blocks_invalid_model | `hook.test.ts`, same name |
| TestRuntime | test_footer_lists_status_plan_file_confirmations_and_next | `core/output.test.ts`, same name |
| TestRuntime | test_footer_without_confirmations_says_none | `core/output.test.ts`, same name |
| TestRuntime | test_error_footer_takes_the_fix_after_the_arrow | `core/output.test.ts`, same name |
| TestRuntime | test_error_footer_for_a_model_error | `core/output.test.ts`, same name |
| TestRuntime | test_token_account_reads_the_claims | `core/output.test.ts`, same name |
| TestRuntime | test_plan_exit_code | `core/output.test.ts`, same name |
| TestRuntime | test_command_line_is_absolute_and_quoted | `core/output.test.ts`, same name |
| TestRuntime | test_venv_is_shared_by_tools_with_the_same_requirements | not ported: dvac has no Python environment to prepare: its libraries are in the published file |
| TestRuntime | test_ensure_deps_does_nothing_when_installed | not ported: dvac has no Python environment to prepare: its libraries are in the published file |
| TestRuntime | test_ensure_deps_creates_the_venv_then_reruns | not ported: dvac has no Python environment to prepare: its libraries are in the published file |
| TestRuntime | test_plan_prints_the_footer_and_exits_0 | `core/output.test.ts`, same name |
| TestFailures | test_invalid_yaml | `failures.test.ts`, same name |
| TestFailures | test_missing_path | `failures.test.ts`, same name |
| TestFailures | test_missing_or_invalid_plan_file | `failures.test.ts`, same name |
| TestFailures | test_value_of_the_wrong_type_is_reported_by_the_schema | `failures.test.ts`, same name |
| TestFailures | test_unexpected_error_and_lost_connection | `failures.test.ts`, same name |
| TestFailures | test_piped_output_is_utf8 | not ported: Node.js always writes UTF-8 |
| TestDoubleConfirmation | test_org_table_and_cascade_delete | `metadata/diff.test.ts`, same name |

## dvac-metadata-docs

| Python class | Python test | dvac |
|---|---|---|
| TestErd | test_example_is_up_to_date | `metadata/erd.test.ts`, same name |
| TestErd | test_deterministic | `metadata/erd.test.ts`, same name |
| TestErd | test_entities_keys_and_types | `metadata/erd.test.ts`, same name |
| TestErd | test_primary_column_first | `metadata/erd.test.ts`, same name |
| TestErd | test_relationship_cardinality_and_cascade | `metadata/erd.test.ts`, same name |
| TestErd | test_external_target_uses_logical_name | `metadata/erd.test.ts`, same name |
| TestErd | test_quotes_in_labels | `metadata/erd.test.ts`, same name |
| TestErd | test_tables_filter_and_no_columns | `metadata/erd.test.ts`, same name |
| TestErd | test_language | `metadata/erd.test.ts`, same name |
| TestErd | test_invalid_model_is_refused | `metadata/erd.test.ts`, same name |
| TestOutput | test_invalid_yaml_is_a_message | `metadata/erd.test.ts`, same name |
| TestOutput | test_write_then_check | `metadata/erd.test.ts`, same name |
| TestOutput | test_check_needs_out_and_file | `metadata/erd.test.ts`, same name |

## dvac-metadata-solution

| Python class | Python test | dvac |
|---|---|---|
| TestRoundTrip | test_samples_already_match | `metadata/solution.test.ts`, same name |
| TestRoundTrip | test_import_into_empty_model | `metadata/solution.test.ts`, same name |
| TestRoundTrip | test_new_file_order_and_style | `metadata/solution.test.ts`, same name |
| TestAlign | test_diff_shows_lines_that_look_like_a_header | `metadata/solution.test.ts`, same name |
| TestAlign | test_value_of_the_wrong_type_is_a_model_error | `metadata/solution.test.ts`, same name |
| TestAlign | test_invalid_xml_names_the_file | `metadata/solution.test.ts`, same name |
| TestAlign | test_solution_without_manifest_is_refused | `metadata/solution.test.ts`, same name |
| TestAlign | test_invalid_yaml_is_an_error_status | `metadata/solution.test.ts`, same name |
| TestAlign | test_changed_file_shows_diff_and_keeps_others | `metadata/solution.test.ts`, same name |
| TestAlign | test_model_only_entries_are_kept | `metadata/solution.test.ts`, same name |
| TestAlign | test_existing_column_keeps_its_unmanaged_fields | `metadata/solution.test.ts`, same name |
| TestAlign | test_new_column_in_existing_table | `metadata/solution.test.ts`, same name |
| TestAlign | test_tables_filter | `metadata/solution.test.ts`, same name |
| TestSkipped | test_components_the_format_cannot_hold | `metadata/solution.test.ts`, same name |
| TestSkipped | test_polymorphic_lookup | `metadata/solution.test.ts`, same name |
| TestErrors | test_invalid_result_writes_nothing | `metadata/solution.test.ts`, same name |
| TestErrors | test_not_an_unpacked_solution | `metadata/solution.test.ts`, same name |
| TestErrors | test_two_solutions_that_disagree | `metadata/solution.test.ts`, same name |
| TestErrors | test_two_solutions_add_columns | `metadata/solution.test.ts`, same name |
| TestLanguages | test_labels_become_maps_with_several_languages | `metadata/solution.test.ts`, same name |
| TestCompare | test_samples_are_in_sync | `metadata/solution.test.ts`, same name |
| TestCompare | test_differences_by_section | `metadata/solution.test.ts`, same name |
| TestCompare | test_table_only_on_one_side | `metadata/solution.test.ts`, same name |
| TestCompare | test_value_the_model_declares_differently | `metadata/solution.test.ts`, same name |
| TestCompare | test_choice_option | `metadata/solution.test.ts`, same name |
| TestCompare | test_tables_filter | `metadata/solution.test.ts`, same name |
| TestCompare | test_no_model | `metadata/solution.test.ts`, same name |
| TestSolutionReadOnly | test_no_subcommand_touches_the_solution | `metadata/solution.test.ts`, same name |
| TestSolutionReadOnly | test_model_inside_the_solution_is_refused | `metadata/solution.test.ts`, same name |

## dvac-security

| Python class | Python test | dvac |
|---|---|---|
| TestValidate | test_samples_are_valid | `security/validate.test.ts`, same name |
| TestValidate | test_duplicate_role_name_case_insensitive | `security/validate.test.ts`, same name |
| TestValidate | test_unknown_level | `security/validate.test.ts`, same name |
| TestValidate | test_unknown_verb | `security/validate.test.ts`, same name |
| TestValidate | test_table_key_must_be_a_logical_name | `security/validate.test.ts`, same name |
| TestValidate | test_privilege_name_pattern | `security/validate.test.ts`, same name |
| TestValidate | test_names_must_be_text | `security/validate.test.ts`, same name |
| TestValidate | test_privilege_listed_twice_with_other_case | `security/validate.test.ts`, same name |
| TestValidate | test_name_with_spaces_around | `security/validate.test.ts`, same name |
| TestValidate | test_role_file_outside_roles_dir | `security/validate.test.ts`, same name |
| TestValidate | test_single_file_without_meta | `security/validate.test.ts`, same name |
| TestDiff | test_new_roles_are_created_with_their_full_privilege_set | `security/diff.test.ts`, same name |
| TestDiff | test_mirror_is_empty | `security/diff.test.ts`, same name |
| TestDiff | test_grant_depth_and_revoke | `security/diff.test.ts`, same name |
| TestDiff | test_none_level_means_no_access | `security/diff.test.ts`, same name |
| TestDiff | test_role_update_and_solution_membership | `security/diff.test.ts`, same name |
| TestDiff | test_unmanaged_attributes_are_left_alone | `security/diff.test.ts`, same name |
| TestDiff | test_unknown_table_and_privilege_are_blocked | `security/diff.test.ts`, same name |
| TestDiff | test_level_not_supported_is_blocked | `security/diff.test.ts`, same name |
| TestDiff | test_missing_verb_on_table_is_blocked | `security/diff.test.ts`, same name |
| TestDiff | test_same_privilege_declared_twice_is_blocked | `security/diff.test.ts`, same name |
| TestDiff | test_managed_role_is_blocked | `security/diff.test.ts`, same name |
| TestDiff | test_duplicate_server_names_are_blocked | `security/diff.test.ts`, same name |
| TestDiff | test_solution_roles_outside_the_model_are_unmanaged | `security/diff.test.ts`, same name |
| TestReadServer | test_normalises_roles_privileges_and_levels | `security/diff.test.ts`, same name |
| TestApply | test_batches_group_grants_of_one_role | `security/apply.test.ts`, same name |
| TestApply | test_create_sets_the_exact_privilege_set | `security/apply.test.ts`, same name |
| TestApply | test_grant_and_revoke_calls | `security/apply.test.ts`, same name |
| TestApply | test_stale_plan_is_refused | `security/apply.test.ts`, same name |
| TestDevGuard | test_stage_must_be_dev | `security/apply.test.ts`, same name |
| TestDevGuard | test_same_url_as_uat | `security/apply.test.ts`, same name |
| TestDevGuard | test_managed_solution_is_refused | `security/apply.test.ts`, same name |
| TestSharedBlock | test_shared_code_is_identical | not ported: the domains share src/core instead of copies |
| TestFailures | test_missing_plan_file | `security/validate.test.ts`, same name |
| TestFailures | test_value_of_the_wrong_type_is_reported_by_the_schema | `security/validate.test.ts`, same name |
| TestHook | test_ignores_other_files | `hook.test.ts`, same name |
| TestHook | test_blocks_invalid_model | `hook.test.ts`, same name |
| TestAdopt | test_adopted_file_plans_empty | `security/apply.test.ts`, same name |
| TestAdopt | test_refuses_to_overwrite | `security/apply.test.ts`, same name |

## dvac-security-docs

| Python class | Python test | dvac |
|---|---|---|
| TestDocument | test_example_is_up_to_date | `security/doc.test.ts`, same name |
| TestDocument | test_deterministic | `security/doc.test.ts`, same name |
| TestDocument | test_summary | `security/doc.test.ts`, same name |
| TestDocument | test_matrix | `security/doc.test.ts`, same name |
| TestDocument | test_role_diagram | `security/doc.test.ts`, same name |
| TestDocument | test_role_grid | `security/doc.test.ts`, same name |
| TestDocument | test_empty_role | `security/doc.test.ts`, same name |
| TestDocument | test_file_path_finds_model | `security/doc.test.ts`, same name |
| TestFilters | test_roles_filter | `security/doc.test.ts`, same name |
| TestFilters | test_unknown_role_is_an_error | `security/doc.test.ts`, same name |
| TestFilters | test_tables_filter | `security/doc.test.ts`, same name |
| TestModel | test_invalid_model_is_refused | `security/doc.test.ts`, same name |
| TestModel | test_no_model | `security/doc.test.ts`, same name |
| TestModel | test_no_role | `security/doc.test.ts`, same name |
| TestOutput | test_write_then_check | `security/doc.test.ts`, same name |
| TestOutput | test_check_needs_out | `security/doc.test.ts`, same name |

## dvac-security-solution

| Python class | Python test | dvac |
|---|---|---|
| TestImport | test_diff_shows_lines_that_look_like_a_header | `security/solution.test.ts`, same name |
| TestImport | test_value_of_the_wrong_type_is_a_model_error | `security/solution.test.ts`, same name |
| TestImport | test_invalid_xml_names_the_file | `security/solution.test.ts`, same name |
| TestImport | test_solution_without_manifest_is_refused | `security/solution.test.ts`, same name |
| TestImport | test_invalid_yaml_is_an_error_status | `security/solution.test.ts`, same name |
| TestImport | test_samples_already_match | `security/solution.test.ts`, same name |
| TestImport | test_import_into_empty_model | `security/solution.test.ts`, same name |
| TestImport | test_level_change_keeps_the_layout | `security/solution.test.ts`, same name |
| TestImport | test_model_only_privilege_is_kept | `security/solution.test.ts`, same name |
| TestImport | test_new_privilege_on_a_known_table | `security/solution.test.ts`, same name |
| TestImport | test_roles_filter | `security/solution.test.ts`, same name |
| TestImport | test_not_an_unpacked_solution | `security/solution.test.ts`, same name |
| TestCompare | test_samples_are_in_sync | `security/solution.test.ts`, same name |
| TestCompare | test_differences_by_section | `security/solution.test.ts`, same name |
| TestCompare | test_role_only_on_one_side | `security/solution.test.ts`, same name |
| TestCompare | test_table_outside_the_solution_is_not_guessed | `security/solution.test.ts`, same name |
| TestCompare | test_no_model | `security/solution.test.ts`, same name |
| TestOptionalRoleFields | test_undeclared_and_different | `security/solution.test.ts`, same name |
| TestOptionalRoleFields | test_not_carried_keeps_the_file | `security/solution.test.ts`, same name |
| TestSolutionReadOnly | test_no_subcommand_touches_the_solution | `security/solution.test.ts`, same name |
| TestSolutionReadOnly | test_model_inside_the_solution_is_refused | `security/solution.test.ts`, same name |

## dvac-plugins

| Python class | Python test | dvac |
|---|---|---|
| TestValidate | test_samples_are_valid | `plugins/validate.test.ts`, same name |
| TestValidate | test_custom_api_name_must_be_text | `plugins/validate.test.ts`, same name |
| TestValidate | test_assembly_is_not_discouraged | `plugins/validate.test.ts`, same name |
| TestValidate | test_package_needs_prefix | `plugins/validate.test.ts`, same name |
| TestValidate | test_exactly_one_of_package_or_assembly | `plugins/validate.test.ts`, same name |
| TestValidate | test_custom_api_description_lengths | `plugins/validate.test.ts`, same name |
| TestValidate | test_async_only_in_post_operation | `plugins/validate.test.ts`, same name |
| TestValidate | test_update_without_filtering_attributes_is_allowed | `plugins/validate.test.ts`, same name |
| TestValidate | test_image_rules | `plugins/validate.test.ts`, same name |
| TestValidate | test_image_may_capture_every_column | `plugins/validate.test.ts`, same name |
| TestValidate | test_duplicate_step_name | `plugins/validate.test.ts`, same name |
| TestValidate | test_explicit_name_solves_duplicates | `plugins/validate.test.ts`, same name |
| TestValidate | test_async_auto_delete_needs_async | `plugins/validate.test.ts`, same name |
| TestValidate | test_main_operation_stage_points_to_custom_apis | `plugins/validate.test.ts`, same name |
| TestValidate | test_custom_api_rules | `plugins/validate.test.ts`, same name |
| TestValidate | test_custom_api_prefix | `plugins/validate.test.ts`, same name |
| TestValidate | test_function_needs_a_response | `plugins/validate.test.ts`, same name |
| TestValidate | test_param_table_only_for_entity_types | `plugins/validate.test.ts`, same name |
| TestValidate | test_steps_on_custom_api_respect_allowed_steps | `plugins/validate.test.ts`, same name |
| TestValidate | test_duplicate_unit_across_files | `plugins/validate.test.ts`, same name |
| TestValidate | test_source_scan | `plugins/validate.test.ts`, same name |
| TestValidate | test_sources_under_bin_are_ignored | `plugins/validate.test.ts`, same name |
| TestValidate | test_source_with_a_byte_order_mark | `plugins/validate.test.ts`, same name |
| TestValidate | test_nupkg_id_mismatch_warns | `plugins/validate.test.ts`, same name |
| TestArtifact | test_missing_build_output | `plugins/validate.test.ts`, same name |
| TestArtifact | test_highest_version_wins | `plugins/validate.test.ts`, same name |
| TestDiff | test_identical_server_has_no_changes | `plugins/diff.test.ts`, same name |
| TestDiff | test_empty_server_creates_everything_in_order | `plugins/diff.test.ts`, same name |
| TestDiff | test_yaml_without_id_records_it | `plugins/diff.test.ts`, same name |
| TestDiff | test_id_pointing_elsewhere_is_blocked | `plugins/diff.test.ts`, same name |
| TestDiff | test_id_without_server_package_is_blocked | `plugins/diff.test.ts`, same name |
| TestDiff | test_new_content_is_pushed | `plugins/diff.test.ts`, same name |
| TestDiff | test_unreadable_content_falls_back_to_version | `plugins/diff.test.ts`, same name |
| TestDiff | test_step_update_lists_before_after | `plugins/diff.test.ts`, same name |
| TestDiff | test_step_that_loses_its_table_is_blocked | `plugins/diff.test.ts`, same name |
| TestDiff | test_message_compare_is_case_insensitive | `plugins/diff.test.ts`, same name |
| TestDiff | test_unmanaged_optional_fields_are_ignored | `plugins/diff.test.ts`, same name |
| TestDiff | test_filtering_attributes_compare_as_sets | `plugins/diff.test.ts`, same name |
| TestDiff | test_server_only_step_and_image_are_deleted_first | `plugins/diff.test.ts`, same name |
| TestDiff | test_renamed_step_is_delete_plus_create | `plugins/diff.test.ts`, same name |
| TestDiff | test_image_update | `plugins/diff.test.ts`, same name |
| TestDiff | test_custom_api_immutable_field_is_blocked | `plugins/diff.test.ts`, same name |
| TestDiff | test_custom_api_display_name_is_updated | `plugins/diff.test.ts`, same name |
| TestDiff | test_parameter_rules | `plugins/diff.test.ts`, same name |
| TestDiff | test_other_custom_apis_of_the_package_are_unmanaged | `plugins/diff.test.ts`, same name |
| TestDiff | test_missing_type_in_package_is_blocked_unless_pushed | `plugins/diff.test.ts`, same name |
| TestDiff | test_missing_type_in_assembly_is_created | `plugins/diff.test.ts`, same name |
| TestCustomApiImplementationStep | test_implementation_step_gives_an_empty_plan | `plugins/diff.test.ts`, same name |
| TestCustomApiImplementationStep | test_undeclared_user_step_on_the_same_type_is_still_deleted | `plugins/diff.test.ts`, same name |
| TestDuplicateNames | test_read_keeps_the_clash_visible | `plugins/diff.test.ts`, same name |
| TestDuplicateNames | test_duplicate_step_is_blocked_and_never_touched | `plugins/diff.test.ts`, same name |
| TestDuplicateNames | test_duplicate_image_is_blocked | `plugins/diff.test.ts`, same name |
| TestSolutionMembership | test_every_component_kind_is_added_to_the_solution | `plugins/diff.test.ts`, same name |
| TestSolutionMembership | test_step_image_is_never_added | `plugins/diff.test.ts`, same name |
| TestSolutionMembership | test_package_assembly_is_never_added | `plugins/diff.test.ts`, same name |
| TestSolutionMembership | test_standalone_assembly_is_added | `plugins/diff.test.ts`, same name |
| TestSolutionMembership | test_membership_runs_after_other_changes | `plugins/diff.test.ts`, same name |
| TestSolutionMembership | test_unknown_component_type_is_a_note | `plugins/diff.test.ts`, same name |
| TestApplier | test_full_creation_uses_the_solution_header | `plugins/apply.test.ts`, same name |
| TestApplier | test_package_upload_is_base64_of_the_nupkg | `plugins/apply.test.ts`, same name |
| TestApplier | test_step_and_image_payloads | `plugins/apply.test.ts`, same name |
| TestApplier | test_custom_api_payload | `plugins/apply.test.ts`, same name |
| TestApplier | test_membership_update_adds_component | `plugins/apply.test.ts`, same name |
| TestApplier | test_add_component_validation_error_is_not_retried | `plugins/apply.test.ts`, same name |
| TestApplier | test_package_assembly_refused_by_the_server_is_a_note | `plugins/apply.test.ts`, same name |
| TestApplier | test_other_membership_errors_still_fail | `plugins/apply.test.ts`, same name |
| TestApplier | test_delete_and_disable | `plugins/apply.test.ts`, same name |
| TestApplier | test_push_runs_pac_against_the_dev_url | `plugins/apply.test.ts`, same name |
| TestWriteId | test_replaces_null_and_keeps_comment | `plugins/apply.test.ts`, same name |
| TestWriteId | test_inserts_after_name_when_missing | `plugins/apply.test.ts`, same name |
| TestWriteId | test_empty_id_is_filled | `plugins/apply.test.ts`, same name |
| TestWriteId | test_flow_style_is_refused | `plugins/apply.test.ts`, same name |
| TestPac | test_push_command_targets_dev_explicitly | `plugins/apply.test.ts`, same name |
| TestExport | test_export_creates_the_folder | `plugins/apply.test.ts`, same name |
| TestExport | test_export_round_trips_to_an_empty_plan | `plugins/apply.test.ts`, same name |
| TestDevGuard | test_stage_must_be_dev | `plugins/apply.test.ts`, same name |
| TestDevGuard | test_managed_solution_is_refused | `plugins/apply.test.ts`, same name |
| TestSharedBlock | test_shared_code_is_identical | not ported: the domains share src/core instead of copies |
| TestApiRetry | test_fatal_code_fails_at_once | `plugins/apply.test.ts`, same name |
| TestApiRetry | test_code_is_retried_by_default | `plugins/apply.test.ts`, same name |
| TestFailures | test_missing_plan_file | `plugins/validate.test.ts`, same name |
| TestHook | test_ignores_other_files | `hook.test.ts`, same name |
| TestHook | test_blocks_invalid_model | `hook.test.ts`, same name |
| TestHook | test_warnings_are_returned_as_context | `hook.test.ts`, same name |

## dvac-plugins-docs

| Python class | Python test | dvac |
|---|---|---|
| TestPipeline | test_example_is_up_to_date | `plugins/doc.test.ts`, same name |
| TestPipeline | test_deterministic | `plugins/doc.test.ts`, same name |
| TestPipeline | test_groups_sorted_by_table_then_message | `plugins/doc.test.ts`, same name |
| TestPipeline | test_execution_order | `plugins/doc.test.ts`, same name |
| TestPipeline | test_diagram_links | `plugins/doc.test.ts`, same name |
| TestPipeline | test_custom_api_main_operation | `plugins/doc.test.ts`, same name |
| TestPipeline | test_tables_filter | `plugins/doc.test.ts`, same name |
| TestPipeline | test_invalid_model_is_refused | `plugins/doc.test.ts`, same name |
| TestCustomApis | test_overview_diagram | `plugins/doc.test.ts`, same name |
| TestCustomApis | test_signature | `plugins/doc.test.ts`, same name |
| TestCustomApis | test_source_paths_are_relative | `plugins/doc.test.ts`, same name |
| TestOutput | test_write_then_check | `plugins/doc.test.ts`, same name |
| TestOutput | test_check_needs_out | `plugins/doc.test.ts`, same name |

## dvac-plugins-solution

| Python class | Python test | dvac |
|---|---|---|
| TestRoundTrip | test_samples_already_match | `plugins/solution.test.ts`, same name |
| TestRoundTrip | test_import_into_empty_repo | `plugins/solution.test.ts`, same name |
| TestAlign | test_diff_shows_lines_that_look_like_a_header | `plugins/solution.test.ts`, same name |
| TestAlign | test_value_of_the_wrong_type_is_a_model_error | `plugins/solution.test.ts`, same name |
| TestAlign | test_invalid_xml_names_the_file | `plugins/solution.test.ts`, same name |
| TestAlign | test_solution_without_manifest_is_refused | `plugins/solution.test.ts`, same name |
| TestAlign | test_invalid_yaml_is_an_error_status | `plugins/solution.test.ts`, same name |
| TestAlign | test_values_the_solution_lacks_are_kept | `plugins/solution.test.ts`, same name |
| TestAlign | test_model_only_step_is_kept | `plugins/solution.test.ts`, same name |
| TestAlign | test_class_learned_from_another_step | `plugins/solution.test.ts`, same name |
| TestAlign | test_unknown_class_is_skipped | `plugins/solution.test.ts`, same name |
| TestAlign | test_two_packages_need_the_existing_files | `plugins/solution.test.ts`, same name |
| TestErrors | test_invalid_result_writes_nothing | `plugins/solution.test.ts`, same name |
| TestErrors | test_not_an_unpacked_solution | `plugins/solution.test.ts`, same name |
| TestNewFileLocation | test_new_file_goes_next_to_the_csproj | `plugins/solution.test.ts`, same name |
| TestNewFileLocation | test_no_csproj_stops_with_a_fix | `plugins/solution.test.ts`, same name |
| TestNewFileLocation | test_projects_dir_for_a_project_not_created_yet | `plugins/solution.test.ts`, same name |
| TestNewFileLocation | test_existing_files_are_found_wherever_they_are | `plugins/solution.test.ts`, same name |
| TestCompare | test_samples_are_in_sync | `plugins/solution.test.ts`, same name |
| TestCompare | test_differences_by_section | `plugins/solution.test.ts`, same name |
| TestCompare | test_unit_only_in_the_solution | `plugins/solution.test.ts`, same name |
| TestCompare | test_unknown_class_is_not_reported_as_missing | `plugins/solution.test.ts`, same name |
| TestSolutionReadOnly | test_no_subcommand_touches_the_solution | `plugins/solution.test.ts`, same name |
| TestSolutionReadOnly | test_projects_dir_inside_the_solution_is_refused | `plugins/solution.test.ts`, same name |
| TestSolutionReadOnly | test_plugin_file_inside_the_solution_is_ignored | `plugins/solution.test.ts`, same name |

## dvac-data

| Python class | Python test | dvac |
|---|---|---|
| TestValidate | test_samples_are_valid | `data/validate.test.ts`, same name |
| TestValidate | test_yaml_dates_become_iso_strings | `data/validate.test.ts`, same name |
| TestValidate | test_base_needs_key | `data/validate.test.ts`, same name |
| TestValidate | test_file_name_is_the_table | `data/validate.test.ts`, same name |
| TestValidate | test_logical_names_are_lowercase | `data/validate.test.ts`, same name |
| TestValidate | test_row_must_set_the_key | `data/validate.test.ts`, same name |
| TestValidate | test_duplicate_keys_ignore_case | `data/validate.test.ts`, same name |
| TestValidate | test_no_guid_and_no_statecode | `data/validate.test.ts`, same name |
| TestValidate | test_deletion_needs_a_filter | `data/validate.test.ts`, same name |
| TestValidate | test_overlay_can_turn_deletion_on_only_with_a_filter | `data/validate.test.ts`, same name |
| TestValidate | test_filter_without_deletion_is_a_warning | `data/validate.test.ts`, same name |
| TestValidate | test_unknown_deletion_value | `data/validate.test.ts`, same name |
| TestValidate | test_overlay_key_must_match_base | `data/validate.test.ts`, same name |
| TestValidate | test_overlay_without_base_needs_key | `data/validate.test.ts`, same name |
| TestValidate | test_reference_value_shape | `data/validate.test.ts`, same name |
| TestValidate | test_reference_to_a_row_missing_from_the_model_warns | `data/validate.test.ts`, same name |
| TestValidate | test_validate_path_finds_the_data_root_from_a_stage_file | `data/validate.test.ts`, same name |
| TestValidate | test_a_path_that_does_not_exist_is_an_error | `data/validate.test.ts`, same name |
| TestCompose | test_overlay_merges_rows_by_key | `data/validate.test.ts`, same name |
| TestCompose | test_other_stages_get_the_base_only | `data/validate.test.ts`, same name |
| TestCompose | test_overlay_adds_rows_and_overrides_settings | `data/validate.test.ts`, same name |
| TestStageGuard | test_stage_is_required | `data/environment.test.ts`, same name |
| TestStageGuard | test_reads_the_stage_dotenv | `data/environment.test.ts`, same name |
| TestStageGuard | test_declared_stage_must_match | `data/environment.test.ts`, same name |
| TestStageGuard | test_url_used_by_another_stage_is_refused | `data/environment.test.ts`, same name |
| TestStageGuard | test_flags_win_and_carry_the_stage | `data/environment.test.ts`, same name |
| TestStageGuard | test_environment_variables_must_declare_the_stage | `data/environment.test.ts`, same name |
| TestStageGuard | test_missing_source | `data/environment.test.ts`, same name |
| TestConfirmation | test_dev_needs_no_typed_confirmation | `data/environment.test.ts`, same name |
| TestConfirmation | test_outside_dev_the_url_is_required | `data/environment.test.ts`, same name |
| TestConfirmation | test_outside_dev_deletes_need_their_count | `data/environment.test.ts`, same name |
| TestDiff | test_create | `data/diff.test.ts`, same name |
| TestDiff | test_no_change | `data/diff.test.ts`, same name |
| TestDiff | test_update_lists_old_and_new | `data/diff.test.ts`, same name |
| TestDiff | test_key_matches_case_insensitively | `data/diff.test.ts`, same name |
| TestDiff | test_date_key_matches_however_it_is_written | `data/diff.test.ts`, same name |
| TestDiff | test_reference_to_an_existing_row_is_bound_by_guid | `data/diff.test.ts`, same name |
| TestDiff | test_reference_to_a_row_this_plan_creates_is_linked_after | `data/diff.test.ts`, same name |
| TestDiff | test_missing_reference_is_blocked | `data/diff.test.ts`, same name |
| TestDiff | test_owner_by_match | `data/diff.test.ts`, same name |
| TestDiff | test_clearing_a_lookup_removes_the_reference | `data/diff.test.ts`, same name |
| TestDiff | test_value_errors_are_blocked | `data/diff.test.ts`, same name |
| TestDiff | test_table_errors_block_the_table | `data/diff.test.ts`, same name |
| TestDiff | test_deactivate_rows_missing_from_the_file | `data/diff.test.ts`, same name |
| TestDiff | test_delete_rows_missing_from_the_file | `data/diff.test.ts`, same name |
| TestDiff | test_row_outside_the_filter_warns | `data/diff.test.ts`, same name |
| TestDiff | test_bypass_is_reported_and_needs_the_privilege | `data/diff.test.ts`, same name |
| TestDiff | test_no_bypass_section_without_changes | `data/diff.test.ts`, same name |
| TestDiff | test_deletes_run_last_and_children_first | `data/diff.test.ts`, same name |
| TestReadServer | test_reads_rows_and_references_then_diffs | `data/diff.test.ts`, same name |
| TestReadServer | test_missing_table_and_inactive_key_block | `data/diff.test.ts`, same name |
| TestHelpers | test_key_segment_quotes_and_encodes | `data/diff.test.ts`, same name |
| TestHelpers | test_query_options_are_encoded | `data/diff.test.ts`, same name |
| TestHelpers | test_bypass_headers_combine | `data/diff.test.ts`, same name |
| TestHelpers | test_datetimes_compare_in_utc | `data/diff.test.ts`, same name |
| TestApplier | test_creates_then_links_then_removals_with_bypass_headers | `data/apply.test.ts`, same name |
| TestBulkApply | test_creates_go_in_one_create_multiple_then_links_in_one_update_multiple | `data/apply.test.ts`, same name |
| TestBulkApply | test_targets_carry_the_odata_type_and_the_primary_key | `data/apply.test.ts`, same name |
| TestBulkApply | test_a_failed_batch_is_halved_until_the_failing_row_is_alone | `data/apply.test.ts`, same name |
| TestBulkApply | test_rows_after_the_failing_one_are_not_sent | `data/apply.test.ts`, same name |
| TestBulkApply | test_batches_follow_the_batch_size | `data/apply.test.ts`, same name |
| TestBulkApply | test_batch_size_one_is_row_by_row | `data/apply.test.ts`, same name |
| TestBulkApply | test_unsupported_or_elastic_tables_go_row_by_row | `data/apply.test.ts`, same name |
| TestBulkApply | test_a_message_that_never_works_in_bulk_is_dropped | `data/apply.test.ts`, same name |
| TestBulkApply | test_no_answer_stops_without_splitting | `data/apply.test.ts`, same name |
| TestBulkApply | test_lookup_removals_and_deletes_stay_row_by_row | `data/apply.test.ts`, same name |
| TestBulkApply | test_no_answer_to_a_lookup_removal_is_an_unknown_outcome | `data/apply.test.ts`, same name |
| TestBulkApply | test_groups_keep_the_apply_order | `data/apply.test.ts`, same name |
| TestSharedBlock | test_shared_code_is_identical | not ported: the domains share src/core instead of copies |
| TestFailures | test_missing_plan_file | `data/apply.test.ts`, same name |
| TestHook | test_ignores_other_files | `hook.test.ts`, same name |
| TestHook | test_blocks_invalid_model | `hook.test.ts`, same name |
| TestHook | test_valid_sample_passes | `hook.test.ts`, same name |
| TestPlanFooter | test_outside_dev_the_confirmations_are_placeholders | `data/apply.test.ts`, same name |
| TestPlanFooter | test_dev_needs_no_typed_confirmation | `data/apply.test.ts`, same name |
