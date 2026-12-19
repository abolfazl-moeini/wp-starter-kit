<?php
/**
 * Generator Functions
 *
 * @package WPDevFramework\Functions
 * @since   2.0.11
 */

// Exit if accessed directly
defined('ABSPATH') || exit;

/**
 * Sanitize a CSV download filename against HTTP header injection and path traversal.
 *
 * @since 2.15.1
 *
 * @param string $file_name Raw filename without .csv extension.
 * @return string Safe filename token.
 */
if (!function_exists('wpdev_sanitize_csv_filename')) {
function wpdev_sanitize_csv_filename($file_name): string {
	$clean = preg_replace('/[\x00-\x1F\x7F"\\\\\/;:|<>?*]+/', '-', (string) $file_name);
	$clean = trim((string) $clean, ". \t\n\r\0\x0B-");
	return '' !== $clean ? $clean : 'export';
}
}
 // end wpdev_sanitize_csv_filename;

/**
 * Neutralize spreadsheet formula injection (CSV Injection / CWE-1236) in cell values.
 *
 * Prefixes cells starting with `=`, `+`, `@`, tab, CR, LF, or non-numeric `-`
 * with a single apostrophe while preserving signed negative numbers (e.g. `-1250.50`).
 *
 * @since 2.15.1
 *
 * @param mixed $value Raw cell value.
 * @return string|int|float Safe scalar cell value.
 */
if (!function_exists('wpdev_sanitize_csv_cell')) {
function wpdev_sanitize_csv_cell($value) {
	if (is_int($value) || is_float($value)) {
		return $value;
	}
	if (is_bool($value)) {
		return $value ? '1' : '0';
	}
	if (null === $value) {
		return '';
	}
	if (!is_scalar($value)) {
		$value = function_exists('wp_json_encode') ? (string) wp_json_encode($value) : (string) json_encode($value);
	} else {
		$value = (string) $value;
	}

	if ('' === $value) {
		return '';
	}

	$first   = $value[0];
	$trimmed = ltrim($value, " \t\r\n");
	$lead    = '' !== $trimmed ? $trimmed[0] : '';

	if (in_array($first, array('=', '+', '@', "\t", "\r", "\n"), true) || in_array($lead, array('=', '+', '@'), true)) {
		return "'" . $value;
	}

	if ('-' === $lead && !preg_match('/^\s*-[0-9]+(?:\.[0-9]+)?\s*$/', $value)) {
		return "'" . $value;
	}

	return $value;
}
}
 // end wpdev_sanitize_csv_cell;

/**
 * Generate CSV file
 *
 * @param  string $file_name File name.
 * @param  array  $data Content.
 * @return void
 */
if (!function_exists('wpdev_generate_csv')) {
function wpdev_generate_csv($file_name, $data = array()) {

	$safe_name = wpdev_sanitize_csv_filename((string) $file_name);
	$fp        = fopen('php://output', 'w');

	if ($fp && is_array($data) && $data) {

		if (!headers_sent()) {
			header('Content-Type: text/csv; charset=utf-8');
			header('Content-Disposition: attachment; filename="' . $safe_name . '.csv"');
			header('X-Content-Type-Options: nosniff');
			header('Pragma: no-cache');
			header('Expires: 0');
		}

		foreach ($data as $data_line) {

			if (is_array($data_line)) {

				fputcsv($fp, array_map('wpdev_sanitize_csv_cell', array_values($data_line)));

			} elseif (is_object($data_line)) {

				fputcsv($fp, array_map('wpdev_sanitize_csv_cell', array_values(get_object_vars($data_line))));

			} // end if;

		} // end foreach;

	} // end if;

}
}
 // end wpdev_generate_csv;
