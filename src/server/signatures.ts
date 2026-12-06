// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The functions templates can call, with their parameters, as the utils
// provider (terraform-provider-utils 2.7.0, `hclTemplateFunctions`, and
// `parse_vlans` and `expand_interfaces` of device templates) defines them,
// with index, length, replace, coalesce and lookup as in Terraform and
// without strlen and regexreplace from the release after 2.7.0. The
// descriptions are go-cty's; the provider's own functions have none, so theirs
// follow the Terraform documentation of the same functions, or the provider's
// documentation where Terraform has none.

export interface FunctionParameter {
  name: string;
  /** The type it takes, e.g. `string` or `list of string`. */
  type: string;
  description?: string;
  /** Whether it can be left out, like the default of `lookup`. */
  optional?: boolean;
}

export interface FunctionSignature {
  description: string;
  params: FunctionParameter[];
  /** The parameter any further arguments are of, e.g. `...lists`. */
  varParam?: FunctionParameter;
}

export const SIGNATURES: Record<string, FunctionSignature> = {
  abs: {
    description:
      "If the given number is negative then returns its positive equivalent, or otherwise returns the given number unchanged.",
    params: [{ name: "num", type: "number" }],
  },
  alltrue: {
    description:
      'Returns true if all elements in a given collection are true or "true". It also returns true if the collection is empty.',
    params: [{ name: "list", type: "any type" }],
  },
  anytrue: {
    description:
      'Returns true if any element in a given collection is true or "true". It returns false if the collection is empty.',
    params: [{ name: "list", type: "any type" }],
  },
  base64decode: {
    description: "Decodes a string containing a base64 sequence.",
    params: [{ name: "str", type: "string" }],
  },
  base64encode: {
    description: "Applies base64 encoding to a string.",
    params: [{ name: "str", type: "string" }],
  },
  can: {
    description:
      "Evaluates the given expression and returns a boolean value indicating whether the expression produced a result without any errors.",
    params: [{ name: "expression", type: "expression closure" }],
  },
  ceil: {
    description: "Returns the smallest whole number that is greater than or equal to the given value.",
    params: [{ name: "num", type: "number" }],
  },
  chomp: {
    description: "Removes one or more newline characters from the end of the given string.",
    params: [{ name: "str", type: "string" }],
  },
  chunklist: {
    description: "Splits a single list into multiple lists where each has at most the given number of elements.",
    params: [
      { name: "list", type: "list of any single type", description: "The list to split into chunks." },
      {
        name: "size",
        type: "number",
        description:
          "The maximum length of each chunk. All but the last element of the result is guaranteed to be of exactly this size.",
      },
    ],
  },
  cidrcontains: {
    description:
      "Determines whether a given IP address or an address prefix given in CIDR notation is within a given IP network address prefix.",
    params: [
      { name: "containing_prefix", type: "string" },
      { name: "contained_ip_or_prefix", type: "string" },
    ],
  },
  cidrhost: {
    description: "Calculates a full host IP address for a given host number within a given IP network address prefix.",
    params: [
      { name: "prefix", type: "string" },
      { name: "hostnum", type: "number" },
    ],
  },
  cidrnetmask: {
    description: "Converts an IPv4 address prefix given in CIDR notation into a subnet mask address.",
    params: [{ name: "prefix", type: "string" }],
  },
  cidrsubnet: {
    description: "Calculates a subnet address within a given IP network address prefix.",
    params: [
      { name: "prefix", type: "string" },
      { name: "newbits", type: "number" },
      { name: "netnum", type: "number" },
    ],
  },
  cidrsubnets: {
    description: "Calculates a sequence of consecutive IP address ranges within a particular CIDR prefix.",
    params: [{ name: "prefix", type: "string" }],
    varParam: { name: "newbits", type: "number" },
  },
  coalesce: {
    description:
      "Returns the first of the given arguments that isn't null or an empty string, or raises an error if there is no such argument.",
    params: [],
    varParam: { name: "vals", type: "any type" },
  },
  coalescelist: {
    description: "Returns the first of the given sequences that has a length greater than zero.",
    params: [],
    varParam: { name: "vals", type: "any type", description: "List or tuple values to test in the given order." },
  },
  compact: {
    description: "Removes all empty string elements from the given list of strings.",
    params: [{ name: "list", type: "list of string" }],
  },
  concat: {
    description:
      "Concatenates together all of the given lists or tuples into a single sequence, preserving the input order.",
    params: [],
    varParam: { name: "seqs", type: "any type" },
  },
  contains: {
    description: "Returns true if the given value is a value in the given list, tuple, or set, or false otherwise.",
    params: [
      { name: "list", type: "any type" },
      { name: "value", type: "any type" },
    ],
  },
  csvdecode: {
    description:
      "Parses the given string as Comma Separated Values (as defined by RFC 4180) and returns a map of objects representing the table of data, using the first row as a header row to define the object attributes.",
    params: [{ name: "str", type: "string" }],
  },
  distinct: {
    description: "Removes any duplicate values from the given list, preserving the order of remaining elements.",
    params: [{ name: "list", type: "list of any single type" }],
  },
  element: {
    description:
      "Returns the element with the given index from the given list or tuple, applying the modulo operation to the given index if it's greater than the number of elements.",
    params: [
      { name: "list", type: "any type" },
      { name: "index", type: "number" },
    ],
  },
  endswith: {
    description:
      "Takes two values: a string to check and a suffix string. Returns true if the first string ends with the suffix.",
    params: [
      { name: "str", type: "string" },
      { name: "suffix", type: "string" },
    ],
  },
  expand_interfaces: {
    description:
      'Expands interface ranges in CLI notation to a list of interface IDs, in the given order: `expand_interfaces("1/10,1/20-23")` is `["1/10", "1/20", "1/21", "1/22", "1/23"]`. A range applies to the last number of an ID (e.g. `1/1/1-4` for breakout ports, `10-12` for port-channels) and covers at most 1024 interfaces.',
    params: [
      {
        name: "interfaces",
        type: "any type",
        description: 'A string such as `"1/10,1/20-23"`, or a list of them.',
      },
    ],
  },
  fail: {
    description: "Stops rendering with the given error message.",
    params: [{ name: "message", type: "string" }],
  },
  flatten: {
    description:
      "Transforms a list, set, or tuple value into a tuple by replacing any given elements that are themselves sequences with a flattened tuple of all of the nested elements concatenated together.",
    params: [{ name: "list", type: "any type" }],
  },
  floor: {
    description: "Returns the greatest whole number that is less than or equal to the given value.",
    params: [{ name: "num", type: "number" }],
  },
  format: {
    description:
      'Constructs a string by applying formatting verbs to a series of arguments, using a similar syntax to the C function \\"printf\\".',
    params: [{ name: "format", type: "string" }],
    varParam: { name: "args", type: "any type" },
  },
  formatdate: {
    description:
      "Formats a timestamp given in RFC 3339 syntax into another timestamp in some other machine-oriented time syntax, as described in the format string.",
    params: [
      { name: "format", type: "string" },
      { name: "time", type: "string" },
    ],
  },
  formatlist: {
    description:
      'Constructs a list of strings by applying formatting verbs to a series of arguments, using a similar syntax to the C function \\"printf\\".',
    params: [{ name: "format", type: "string" }],
    varParam: { name: "args", type: "any type" },
  },
  indent: {
    description: "Adds a given number of spaces after each newline character in the given string.",
    params: [
      { name: "spaces", type: "number", description: "Number of spaces to add after each newline character." },
      { name: "str", type: "string", description: "The string to transform." },
    ],
  },
  index: {
    description:
      "Returns the zero-based position of the first element of the given list that equals the given value, or raises an error if there is no such element.",
    params: [
      { name: "list", type: "any type", description: "The list or tuple to search." },
      { name: "value", type: "any type", description: "The value to search for." },
    ],
  },
  join: {
    description: "Concatenates together the elements of all given lists with a delimiter, producing a single string.",
    params: [{ name: "separator", type: "string", description: "Delimiter to insert between the given strings." }],
    varParam: { name: "lists", type: "list of string", description: "One or more lists of strings to join." },
  },
  jsondecode: {
    description:
      "Parses the given string as JSON and returns a value corresponding to what the JSON document describes.",
    params: [{ name: "str", type: "string" }],
  },
  jsonencode: {
    description: "Returns a string containing a JSON representation of the given value.",
    params: [{ name: "val", type: "any type" }],
  },
  keys: {
    description: "Returns a list of the keys of the given map in lexicographical order.",
    params: [
      {
        name: "inputMap",
        type: "any type",
        description:
          "The map to extract keys from. May instead be an object-typed value, in which case the result is a tuple of the object attributes.",
      },
    ],
  },
  length: {
    description:
      "Returns the length of the given value: the number of characters of a string, the number of elements of a list, set or map, or the number of attributes of an object.",
    params: [{ name: "value", type: "any type" }],
  },
  log: {
    description: "Returns the logarithm of the given number in the given base.",
    params: [
      { name: "num", type: "number" },
      { name: "base", type: "number" },
    ],
  },
  lookup: {
    description:
      "Returns the value of the element with the given key from the given map or object, or returns the default value if there is no such element. Without a default value, a missing key is an error.",
    params: [
      { name: "inputMap", type: "any type" },
      { name: "key", type: "string" },
      { name: "default", type: "any type", optional: true },
    ],
  },
  lower: {
    description: "Returns the given string with all Unicode letters translated to their lowercase equivalents.",
    params: [{ name: "str", type: "string" }],
  },
  max: {
    description: "Returns the numerically greatest of all of the given numbers.",
    params: [],
    varParam: { name: "numbers", type: "number" },
  },
  merge: {
    description:
      "Merges all of the elements from the given maps into a single map, or the attributes from given objects into a single object.",
    params: [],
    varParam: { name: "maps", type: "any type" },
  },
  min: {
    description: "Returns the numerically smallest of all of the given numbers.",
    params: [],
    varParam: { name: "numbers", type: "number" },
  },
  one: {
    description:
      "Takes a list, set, or tuple value with either zero or one elements. Returns null for zero elements, and the element for one; raises an error for more.",
    params: [{ name: "list", type: "any type" }],
  },
  parse_vlans: {
    description:
      'Converts VLANs in CLI notation to the `ids` and `ranges` object the device data models use for VLAN lists: `parse_vlans([10, "20-29"])` is `{ids = [10], ranges = [{from = 20, to = 29}]}`. An empty list returns an empty object and null returns null; invalid VLANs (other than IDs from 1 to 4094 and ranges of them) are errors.',
    params: [
      {
        name: "vlans",
        type: "any type",
        description: 'A number, a string such as `"10,20-29"`, or a list of them.',
      },
    ],
  },
  parseint: {
    description:
      "Parses the given string as a number of the given base, or raises an error if the string contains invalid characters.",
    params: [
      { name: "number", type: "any type" },
      { name: "base", type: "number" },
    ],
  },
  pow: {
    description: "Returns the given number raised to the given power (exponentiation).",
    params: [
      { name: "num", type: "number" },
      { name: "power", type: "number" },
    ],
  },
  range: {
    description: "Returns a list of numbers spread evenly over a particular range.",
    params: [],
    varParam: { name: "params", type: "number" },
  },
  regex: {
    description:
      "Applies the given regular expression pattern to the given string and returns information about a single match, or raises an error if there is no match.",
    params: [
      { name: "pattern", type: "string" },
      { name: "string", type: "string" },
    ],
  },
  regexall: {
    description:
      "Applies the given regular expression pattern to the given string and returns a list of information about all non-overlapping matches, or an empty list if there are no matches.",
    params: [
      { name: "pattern", type: "string" },
      { name: "string", type: "string" },
    ],
  },
  replace: {
    description:
      "Replaces all instances of the given substring in the given string with the given replacement string. A substring surrounded by slashes is a regular expression, whose groups the replacement can refer to with $1, $2 and so on.",
    params: [
      { name: "str", type: "string", description: "The string to search within." },
      {
        name: "substr",
        type: "string",
        description: "The substring to search for, or a regular expression surrounded by slashes (`/^Eth/`).",
      },
      { name: "replace", type: "string", description: "The new substring to replace substr with." },
    ],
  },
  reverse: {
    description: "Returns the given list with its elements in reverse order.",
    params: [{ name: "list", type: "any type" }],
  },
  setintersection: {
    description: "Returns the intersection of all given sets.",
    params: [{ name: "first_set", type: "set of any single type" }],
    varParam: { name: "other_sets", type: "set of any single type" },
  },
  setproduct: {
    description: "Calculates the cartesian product of two or more sets.",
    params: [],
    varParam: {
      name: "sets",
      type: "any type",
      description:
        "The sets to consider. Also accepts lists and tuples, and if all arguments are of list or tuple type then the result will preserve the input ordering",
    },
  },
  setsubtract: {
    description: "Returns the relative complement of the two given sets.",
    params: [
      { name: "a", type: "set of any single type" },
      { name: "b", type: "set of any single type" },
    ],
  },
  setunion: {
    description: "Returns the union of all given sets.",
    params: [{ name: "first_set", type: "set of any single type" }],
    varParam: { name: "other_sets", type: "set of any single type" },
  },
  signum: {
    description:
      "Returns 0 if the given number is zero, 1 if the given number is positive, or -1 if the given number is negative.",
    params: [{ name: "num", type: "number" }],
  },
  slice: {
    description: "Extracts a subslice of the given list or tuple value.",
    params: [
      { name: "list", type: "any type" },
      { name: "start_index", type: "number" },
      { name: "end_index", type: "number" },
    ],
  },
  sort: {
    description: "Applies a lexicographic sort to the elements of the given list.",
    params: [{ name: "list", type: "list of string" }],
  },
  split: {
    description:
      "Produces a list of one or more strings by splitting the given string at all instances of a given separator substring.",
    params: [
      { name: "separator", type: "string", description: "The substring that delimits the result strings." },
      { name: "str", type: "string", description: "The string to split." },
    ],
  },
  startswith: {
    description:
      "Takes two values: a string to check and a prefix string. Returns true if the string begins with the prefix.",
    params: [
      { name: "str", type: "string" },
      { name: "prefix", type: "string" },
    ],
  },
  strcontains: {
    description:
      "Takes two values: a string to check and an expected substring. Returns true if the substring is found in the string.",
    params: [
      { name: "str", type: "string" },
      { name: "substr", type: "string" },
    ],
  },
  substr: {
    description: "Extracts a substring from the given string.",
    params: [
      { name: "str", type: "string", description: "The input string." },
      { name: "offset", type: "number", description: "The starting offset in Unicode characters." },
      { name: "length", type: "number", description: "The maximum length of the result in Unicode characters." },
    ],
  },
  sum: {
    description: "Takes a list or set of numbers and returns the sum of those numbers.",
    params: [{ name: "list", type: "any type" }],
  },
  timeadd: {
    description:
      "Adds the duration represented by the given duration string to the given RFC 3339 timestamp string, returning another RFC 3339 timestamp.",
    params: [
      { name: "timestamp", type: "string" },
      { name: "duration", type: "string" },
    ],
  },
  title: {
    description: "Replaces one letter after each non-letter and non-digit character with its uppercase equivalent.",
    params: [{ name: "str", type: "string" }],
  },
  tobool: {
    description: "Converts its argument to a boolean value.",
    params: [{ name: "v", type: "any type" }],
  },
  tonumber: {
    description: "Converts its argument to a number value.",
    params: [{ name: "v", type: "any type" }],
  },
  tostring: {
    description: "Converts its argument to a string value.",
    params: [{ name: "v", type: "any type" }],
  },
  trim: {
    description: 'Removes consecutive sequences of characters in "cutset" from the start and end of the given string.',
    params: [
      { name: "str", type: "string", description: "The string to trim." },
      {
        name: "cutset",
        type: "string",
        description:
          "A string containing all of the characters to trim. Each character is taken separately, so the order of characters is insignificant.",
      },
    ],
  },
  trimprefix: {
    description: "Removes the given prefix from the start of the given string, if present.",
    params: [
      { name: "str", type: "string", description: "The string to trim." },
      { name: "prefix", type: "string", description: "The prefix to remove, if present." },
    ],
  },
  trimspace: {
    description:
      "Removes any consecutive space characters (as defined by Unicode) from the start and end of the given string.",
    params: [{ name: "str", type: "string" }],
  },
  trimsuffix: {
    description: "Removes the given suffix from the start of the given string, if present.",
    params: [
      { name: "str", type: "string", description: "The string to trim." },
      { name: "suffix", type: "string", description: "The suffix to remove, if present." },
    ],
  },
  try: {
    description:
      "Evaluates all of its argument expressions in turn and returns the result of the first one that does not produce any errors.",
    params: [],
    varParam: { name: "expressions", type: "expression closure" },
  },
  upper: {
    description: "Returns the given string with all Unicode letters translated to their uppercase equivalents.",
    params: [{ name: "str", type: "string" }],
  },
  values: {
    description:
      "Returns the values of elements of a given map, or the values of attributes of a given object, in lexicographic order by key or attribute name.",
    params: [{ name: "mapping", type: "any type" }],
  },
  zipmap: {
    description:
      "Constructs a map from a list of keys and a corresponding list of values, which must both be of the same length.",
    params: [
      { name: "keys", type: "list of string" },
      { name: "values", type: "any type" },
    ],
  },
};
