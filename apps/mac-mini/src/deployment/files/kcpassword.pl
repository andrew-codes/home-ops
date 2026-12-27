#!/usr/bin/perl
# Writes macOS's automatic sign-in file (/etc/kcpassword) from the password on standard input. macOS reads
# the file at start-up and signs the account in with it; the XOR key below is published, so the file only
# hides the password from a casual read, not from root. Arguments: the file, the owner's name, the group's
# name. The password is padded with zero bytes to a multiple of 12 bytes, always at least one, so the
# decoder finds its end. The key repeats every 11 bytes, as macOS writes it.
use strict;
use warnings;

my ($path, $owner, $group) = @ARGV;
die "usage: kcpassword.pl FILE OWNER GROUP\n" unless defined $group;

my $password = do { local $/; <STDIN> };
die "no password on standard input\n" unless defined $password && length $password;

my @key = (0x7d, 0x89, 0x52, 0x23, 0xd2, 0xbc, 0xdd, 0xea, 0xa3, 0xb9, 0x1f);
my $length = length $password;
my $size = (int($length / 12) + 1) * 12;
$password .= "\0" x ($size - $length);

my $encoded = '';
for my $i (0 .. $size - 1) {
    $encoded .= chr(ord(substr($password, $i, 1)) ^ $key[$i % @key]);
}

umask 077;
open(my $fh, '>', $path) or die "cannot write $path: $!\n";
binmode $fh;
print {$fh} $encoded or die "cannot write $path: $!\n";
close $fh or die "cannot write $path: $!\n";

my $uid = getpwnam($owner);
my $gid = getgrnam($group);
die "no account named $owner\n" unless defined $uid;
die "no group named $group\n" unless defined $gid;
chown $uid, $gid, $path or die "cannot own $path: $!\n";
chmod 0600, $path or die "cannot protect $path: $!\n";
